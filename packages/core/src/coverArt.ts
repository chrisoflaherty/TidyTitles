/**
 * Cover art download service.
 *
 * Ported from the original Python app's `services/cover_art.py`. HTTP goes through an injected
 * `fetch` so tests can mock it.
 */

import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathStem, pathSuffix } from "./associatedFiles";
import { mapConcurrent, OrderedProgress } from "./concurrency";
import type {
  Album,
  Episode,
  MatchedMetadata,
  Movie,
  RenameOperation,
  Track,
} from "./models";
import type { FetchFn } from "./providers/base";
import type { ProgressCallback } from "./renamer";

/** TMDB poster sizes. */
export type TmdbPosterSize =
  | "w92"
  | "w154"
  | "w185"
  | "w342"
  | "w500"
  | "w780"
  | "original";

export interface CoverArtDownloaderOptions {
  /** Filename for movie/TV posters. Default "poster.jpg". */
  filename?: string;
  /** Filename for album art. Default "cover.jpg". */
  musicFilename?: string;
  /** Replace existing cover art. Default false. */
  overwrite?: boolean;
  /** TMDB poster size. Default "w500". */
  size?: TmdbPosterSize | (string & {});
  /** Fetch implementation. Default `globalThis.fetch`. */
  fetch?: FetchFn;
  /** Request timeout in milliseconds. Default 30,000. */
  timeoutMs?: number;
  /**
   * Asked right before each file is written; false skips it. With this set,
   * a missing folder is not created.
   */
  mayWrite?: (file: string) => boolean;
}

/**
 * Folders whose TMDB posters download at once, while nothing goes wrong.
 * TMDB staff say its image CDN only limits simultaneous connections, to 20:
 * https://www.themoviedb.org/talk/62edd3ca46aed400917de201
 */
const TMDB_CONCURRENCY = 6;

/** Where an item's art is saved, and the URLs to try in order. */
interface ArtRequest {
  filename: string;
  urls: string[];
}

interface DownloadResult {
  /** The saved or existing file. Absent when there is no art. */
  path?: string;
  /**
   * Why there is no answer to share. "failed": no response, or an error other
   * than a 404. "slow": the image was arriving when the time ran out.
   */
  trouble?: "failed" | "slow";
}

/** Shared by the folders downloading at once, so that all stop at the first trouble. */
interface ParallelRun {
  stopped: boolean;
  /** Operations whose request failed. */
  failed: number[];
}

/** Replace a path's final extension, like Python's `Path.with_suffix`. */
function withSuffix(filePath: string, suffix: string): string {
  return path.join(path.dirname(filePath), pathStem(filePath) + suffix);
}

/** What is already at `destPath`: art if it is a file, undefined when nothing is there. */
function existingArt(destPath: string): DownloadResult | undefined {
  try {
    const existing = statSync(destPath, { throwIfNoEntry: false });
    return existing && (existing.isFile() ? { path: destPath } : {});
  } catch {
    return {};
  }
}

/** Service for downloading cover art for media files. */
export class CoverArtDownloader {
  static readonly TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
  static readonly CAA_BASE = "https://coverartarchive.org";
  static readonly TMDB_POSTER_SIZE = "w500";
  static readonly TMDB_ORIGINAL_SIZE = "original";

  filename: string;
  musicFilename: string;
  overwrite: boolean;
  size: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly mayWrite: ((file: string) => boolean) | undefined;

  constructor(options: CoverArtDownloaderOptions = {}) {
    this.filename = options.filename ?? "poster.jpg";
    this.musicFilename = options.musicFilename ?? "cover.jpg";
    this.overwrite = options.overwrite ?? false;
    this.size = options.size ?? "w500";
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.mayWrite = options.mayWrite;
  }

  /** TMDB image URL for a poster path such as "/abc.jpg". */
  tmdbImageUrl(posterPath: string): string {
    return `${CoverArtDownloader.TMDB_IMAGE_BASE}/${this.size}${posterPath}`;
  }

  /** Cover Art Archive front-cover URL for a MusicBrainz release ID. */
  static coverArtArchiveUrl(releaseId: string): string {
    return `${CoverArtDownloader.CAA_BASE}/release/${releaseId}/front`;
  }

  /** Download a movie poster. Returns the saved path, or undefined. */
  async downloadForMovie(movie: Movie, destinationDir: string): Promise<string | undefined> {
    return this.downloadForMetadata(movie, destinationDir);
  }

  /** Download the show poster for a TV episode. */
  async downloadForEpisode(
    episode: Episode,
    destinationDir: string,
  ): Promise<string | undefined> {
    return this.downloadForMetadata(episode, destinationDir);
  }

  /** Download album art for a track (undefined when the track has no album). */
  async downloadForTrack(track: Track, destinationDir: string): Promise<string | undefined> {
    return this.downloadForMetadata(track, destinationDir);
  }

  /**
   * Download album art: the album's coverArtUrl first, then the Cover Art
   * Archive for MusicBrainz releases.
   */
  async downloadForAlbum(album: Album, destinationDir: string): Promise<string | undefined> {
    return (await this.downloadArt(this.albumArt(album), destinationDir)).path;
  }

  private posterArt(posterPath: string | undefined): ArtRequest {
    return { filename: this.filename, urls: posterPath ? [this.tmdbImageUrl(posterPath)] : [] };
  }

  private albumArt(album: Album | undefined): ArtRequest {
    const urls: string[] = [];
    if (album?.coverArtUrl) urls.push(album.coverArtUrl);
    if (album?.id && album.provider === "musicbrainz") {
      urls.push(CoverArtDownloader.coverArtArchiveUrl(album.id));
    }
    return { filename: this.musicFilename, urls };
  }

  private artFor(metadata: MatchedMetadata): ArtRequest | undefined {
    switch (metadata.kind) {
      case "movie":
        return this.posterArt(metadata.posterPath);
      case "episode":
        return this.posterArt(metadata.show.posterPath);
      case "track":
        return this.albumArt(metadata.album);
      default:
        return undefined;
    }
  }

  /** Try each URL in order until one gives a file. */
  private async downloadArt(art: ArtRequest, destinationDir: string): Promise<DownloadResult> {
    const destPath = path.join(destinationDir, art.filename);
    let trouble: DownloadResult["trouble"];
    for (const url of art.urls) {
      const result = await this.download(url, destPath);
      if (result.path) return result;
      trouble ??= result.trouble;
    }
    return { trouble };
  }

  /**
   * Download an image to `destPath`. If the file already exists and overwrite
   * is off, nothing is downloaded and the existing path is returned. The
   * extension is adjusted to match the response's content type. Any failure
   * (network, non-200 status, filesystem) gives no path.
   */
  private async download(url: string, destPath: string): Promise<DownloadResult> {
    const existing = this.overwrite ? undefined : existingArt(destPath);
    if (existing) return existing;

    let response: Response | undefined;
    let body: Buffer | undefined;
    try {
      response = await this.fetchFn(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status !== 200) {
        // Left unread, an error page keeps its connection open.
        await response.arrayBuffer().catch(() => undefined);
        return response.status === 404 ? {} : { trouble: "failed" };
      }

      body = Buffer.from(await response.arrayBuffer());
      if (!this.mayWrite) await mkdir(path.dirname(destPath), { recursive: true });

      const contentType = response.headers.get("content-type") ?? "";
      let ext: string;
      if (contentType.includes("jpeg") || contentType.includes("jpg")) ext = ".jpg";
      else if (contentType.includes("png")) ext = ".png";
      else if (contentType.includes("webp")) ext = ".webp";
      else ext = ".jpg";

      const finalPath = pathSuffix(destPath).toLowerCase() === ext ? destPath : withSuffix(destPath, ext);
      if (this.mayWrite && !this.mayWrite(finalPath)) throw new Error("Cover art no longer wanted");
      try {
        await writeFile(finalPath, body, { flag: this.overwrite ? "w" : "wx" });
      } catch (error) {
        if (this.overwrite || (error as NodeJS.ErrnoException).code !== "EEXIST") return {};
        return existingArt(finalPath) ?? {};
      }
      return { path: finalPath };
    } catch (error) {
      if (body) return {};
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { trouble: response && timedOut ? "slow" : "failed" };
    }
  }

  /** Download cover art for any matched metadata. */
  async downloadForMetadata(
    metadata: MatchedMetadata,
    destinationDir: string,
  ): Promise<string | undefined> {
    const art = this.artFor(metadata);
    return art && (await this.downloadArt(art, destinationDir)).path;
  }

  /**
   * Download cover art for completed rename operations, into each
   * destination's directory. Progress counts only completed operations, in
   * order: each is reported once all before it are done.
   *
   * Operations that want the same image in the same place share one request
   * and its result, a missing image (404) included. Any other failure is not
   * shared: the next such operation asks again.
   *
   * TMDB posters download a few folders at a time until the first failure.
   * From then on, and for every other host, downloads run one by one, so a
   * lost connection or a busy host is met by one request at a time.
   *
   * The returned list has one entry per completed operation that produced or
   * found art, in operation order, so the same path can appear more than once
   * (as in the Python).
   */
  async downloadForOperations(
    operations: RenameOperation[],
    progressCallback?: ProgressCallback,
  ): Promise<string[]> {
    const completed = operations.filter((op) => op.status === "completed");
    const results = new Array<string | undefined>(completed.length);

    const progress = new OrderedProgress(completed.length, progressCallback);
    const start = (index: number): void => {
      const op = completed[index];
      if (op) progress.complete(index, `Downloading art: ${path.basename(op.destination)}`);
    };
    start(0);

    const byFolder = new Map<string, number[]>();
    for (const [i, op] of completed.entries()) {
      // Spellings that may be one folder on disk are never worked on at once.
      const key = path.dirname(op.destination).normalize("NFC").toLowerCase();
      const indexes = byFolder.get(key);
      if (indexes) indexes.push(i);
      else byFolder.set(key, [i]);
    }
    const folders = [...byFolder.values()];
    const download = (indexes: readonly number[], run?: ParallelRun) =>
      this.downloadFolder(completed, indexes, results, (i) => start(i + 1), run);

    const run: ParallelRun = { stopped: false, failed: [] };
    const rest = await mapConcurrent(folders, TMDB_CONCURRENCY, async (indexes) =>
      run.stopped || !this.canRunInParallel(completed, indexes) ? indexes : download(indexes, run),
    );

    // One by one, only the first failed request would have been made by now:
    // it counts, and the others that failed beside it are asked for again.
    const failed = run.failed.length > 0 ? Math.min(...run.failed) : undefined;
    if (failed !== undefined) start(failed + 1);
    for (const indexes of rest) await download(indexes.filter((i) => i !== failed));

    return results.filter((result) => result !== undefined);
  }

  /** Full-size posters are large enough to slow each other down past the timeout. */
  private canRunInParallel(
    operations: readonly RenameOperation[],
    indexes: readonly number[],
  ): boolean {
    if (this.size === CoverArtDownloader.TMDB_ORIGINAL_SIZE) return false;
    return indexes.every((i) => operations[i]!.mediaFile.matchedMetadata?.kind !== "track");
  }

  /**
   * Download the art for the operations at `indexes`, all in one folder, into
   * `results`. In a parallel run, returns the operations left when it stopped.
   */
  private async downloadFolder(
    operations: readonly RenameOperation[],
    indexes: readonly number[],
    results: Array<string | undefined>,
    onDone: (index: number) => void,
    run?: ParallelRun,
  ): Promise<readonly number[]> {
    const wanted = new Map<number, { key: string; art: ArtRequest; directory: string }>();
    const lastUse = new Map<string, number>();
    for (const i of indexes) {
      const { mediaFile, destination } = operations[i]!;
      const art = mediaFile.matchedMetadata && this.artFor(mediaFile.matchedMetadata);
      if (!art?.urls.length) continue;
      const directory = path.dirname(destination);
      const key = JSON.stringify([directory, art]);
      wanted.set(i, { key, art, directory });
      lastUse.set(key, i);
    }

    // When replacing files, the last operation's image is the one that
    // stays, so each image takes its turn where it is wanted last.
    const turn = (i: number): number => lastUse.get(wanted.get(i)?.key ?? "") ?? i;
    const ordered = this.overwrite ? [...indexes].sort((a, b) => turn(a) - turn(b)) : indexes;

    const shared = new Map<string, DownloadResult>();
    for (const [n, i] of ordered.entries()) {
      if (run?.stopped) return ordered.slice(n);
      const want = wanted.get(i);
      if (want) {
        const { key, art, directory } = want;
        const existing = this.overwrite
          ? undefined
          : existingArt(path.join(directory, art.filename));
        const result = existing ?? shared.get(key) ?? (await this.downloadArt(art, directory));
        if (result.trouble && run) {
          run.stopped = true;
          if (result.trouble === "failed") run.failed.push(i);
          return ordered.slice(n);
        }
        if (!existing && !result.trouble) shared.set(key, result);
        results[i] = result.path;
      }
      onDone(i);
    }
    return [];
  }
}
