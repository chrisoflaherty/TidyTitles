/**
 * Main service orchestrating the rename workflow.
 *
 * Ported from the original Python app's `services/rename_service.py`:
 *
 *   parseFiles -> fetchMetadata -> generatePreview -> executeRename
 *
 * (`processFiles` runs the first three). Differences from the Python are
 * called out where they occur; in short:
 * - The selection callback may be async.
 * - A provider error on one file no longer aborts the batch: the file is
 *   kept, unmatched, with `lookupError` set, and its operation is skipped
 *   with `skipReason: "lookup_failed"`.
 * - Every skipped operation carries a typed `skipReason`.
 * - Music files (by extension) are always handled as music, even when a
 *   media type is forced.
 * - Destinations are de-duplicated within a batch, and a file that already
 *   has its target name is not auto-versioned against itself.
 */

import path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  generateAssociatedDestination,
  getExtensionsFromSettings,
  pathStem,
  pathSuffix,
  type AssociatedFile,
} from "./associatedFiles";
import { abortable, Limiter, mapConcurrent, OrderedProgress } from "./concurrency";
import type { AssociatedFilesSettings } from "./config";
import type { ConflictStrategy } from "./conflictResolution";
import { episodeTarget, lookupEpisode } from "./episodeLookup";
import { findExactMatch } from "./exactMatch";
import {
  AuthenticationError,
  EpisodeOrderUnavailableError,
  ProviderError,
  RateLimitError,
  TemplateError,
} from "./errors";
import {
  createRenameOperation,
  mediaFileExtension,
  mediaFileName,
  trackFromParsedInfo,
  isMusicInfoComplete,
  type Album,
  type AssociatedFileRename,
  type MediaFile,
  type MediaType,
  type Movie,
  type ParsedMusicInfo,
  type RenameOperation,
  type Track,
  type TVShow,
} from "./models";
import { withTagDetails } from "./trackDetails";
import { createMusicParser, isMusicFile, type MusicParser } from "./musicParser";
import { createParser, type FilenameParser } from "./parser";
import { applyCustomName } from "./customName";
import { AssociatedFileFinder } from "./associatedFileFinder";
import type { MatchCorrection } from "./matchCorrection";
import { nameSeemsTaken, seemsCaseOnlyRename } from "./planChecks";
import type { MovieProvider, MusicProvider, TVProvider } from "./providers/base";
import {
  BATCH_OVERWRITE_MESSAGE,
  FileRenamer,
  type ProgressCallback,
} from "./renamer";
import { scanDirectory, type ScanOptions } from "./scan";
import { CROSS_DEVICE_LINK_MESSAGE, LINK_UNSUPPORTED_MESSAGE } from "./transfer";
import { TemplateEngine, type TemplateContext } from "./template";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** An option offered to the selection callback (all options in one call share a kind). */
export type SelectableOption = Movie | TVShow | Track;

/** Index of the chosen option, or undefined/null to skip the file. */
export type SelectionResult = number | undefined | null;

/**
 * Called when a search returns more than one result. Receives the options
 * and the filename; returns (or resolves to) the chosen index, or
 * undefined/null to leave the file unmatched. An out-of-range index also
 * skips. An error thrown (or a rejection) here is not treated as a lookup
 * failure: it aborts `fetchMetadata`, which is how a front end cancels.
 */
export type SelectionCallback = (
  options: SelectableOption[],
  filename: string,
  context: SelectionContext,
) => SelectionResult | Promise<SelectionResult>;

/** More about the file a selection callback is asked about. */
export interface SelectionContext {
  /** The file's full path (`filename` is its base name). */
  path: string;
}

/** Phase reported by `processFiles` progress. */
export type ProcessPhase = "parse" | "fetch";

/**
 * Progress for `processFiles`: the usual (current, total, message) plus the
 * phase. Any plain `ProgressCallback` can be passed.
 */
export type ProcessProgressCallback = (
  current: number,
  total: number,
  message: string,
  phase: ProcessPhase,
) => void;

/** Broad class of a metadata lookup failure. */
export type LookupErrorKind =
  | "authentication"
  | "rate_limit"
  | "provider"
  | "other"
  /** The provider has no episodes in the chosen episode order for this show. */
  | "order_unavailable";

/** A serializable description of a metadata lookup failure. */
export interface LookupErrorInfo {
  /** "authentication" (bad or missing API key), "rate_limit", "provider" (other API error), or "other". */
  kind: LookupErrorKind;
  /** The error class name, e.g. "AuthenticationError". */
  name: string;
  message: string;
}

/** A media file as returned by `parseFiles` / `fetchMetadata`. */
export interface PlannedMediaFile extends MediaFile {
  /** Set when the provider lookup for this file threw. */
  lookupError?: LookupErrorInfo;
  /**
   * Set when the search found several results and none was chosen: the
   * selection callback skipped the file, or an earlier skip of the same
   * question was reused.
   */
  selectionSkipped?: true;
  /**
   * Set when the user corrected the file after the lookup: chose or cleared
   * its match, or typed its new name (see `matchCorrection.ts`). Never set
   * by a lookup, so the next lookup drops it.
   */
  correction?: MatchCorrection;
}

/**
 * Why an operation was skipped (status "skipped"):
 * - "no_match": no metadata was found (or the user skipped the selection)
 * - "lookup_failed": the provider threw; see `lookupError`
 * - "unknown_metadata": the matched metadata has an unknown kind
 * - "template_error": the template could not be rendered; see `errorMessage`
 * - "duplicate_destination": an earlier file in the batch has the same destination
 * - "same_path": the file already has its target name (set by `executeRename`)
 * - "would_overwrite": the destination exists and overwriting is off, or it is
 *   another file in this batch (set by `executeRename`)
 * - "cross_device_link": hard-link mode, but the destination is on another
 *   volume (set by `applyTransferChecks` and `executeRename`)
 * - "link_unsupported": hard-link mode, but the destination volume has no
 *   hard links (set by `executeRename`)
 * - "match_cleared": the user cleared the file's match, so it is left alone
 *   (set by `PlanCorrector`)
 */
export type SkipReason =
  | "no_match"
  | "lookup_failed"
  | "unknown_metadata"
  | "template_error"
  | "duplicate_destination"
  | "same_path"
  | "would_overwrite"
  | "cross_device_link"
  | "link_unsupported"
  | "match_cleared";

/**
 * The folder a file's new name goes into, chosen per file (for example by
 * the matched media kind); undefined keeps it next to the original.
 */
export type DestinationDirResolver = (mediaFile: PlannedMediaFile) => string | undefined;

export interface PreviewOptions {
  /** Stops planning; the promise then rejects with the signal's reason. */
  signal?: AbortSignal;
  /**
   * For planning the same files again after a correction: the last plan's
   * operations of the files that changed since. Only the folders those files
   * are in, were going to, and go to now are read again; other files keep the
   * associated files the last plan found (a file it did not ask about, such
   * as a duplicate name, is read). Everything is read as usual when the plan
   * depends on the disk in other ways (a conflict strategy other than "skip",
   * or hard links).
   */
  corrected?: readonly PlannedOperation[];
  /** Plan only the media files' own names, without associated files. Default false. */
  nameOnly?: boolean;
}

/** A rename operation produced by `generatePreview`. */
export interface PlannedOperation extends RenameOperation {
  mediaFile: PlannedMediaFile;
  /** Set when status is "skipped". */
  skipReason?: SkipReason;
  /** Copied from the media file when its lookup failed. */
  lookupError?: LookupErrorInfo;
}

export interface RenameServiceOptions {
  /** Filename parser. Default `createParser()`. */
  parser?: FilenameParser;
  /** Movie metadata provider. Default: one that finds nothing. */
  movieProvider?: MovieProvider;
  /** TV metadata provider. Default: one that finds nothing. */
  tvProvider?: TVProvider;
  /**
   * Music metadata provider. When omitted, files with complete tags are
   * matched from their tags as "unverified" and files with incomplete tags
   * are left unmatched (as in the Python).
   */
  musicProvider?: MusicProvider;
  /** Music tag parser. Default `createMusicParser()`. */
  musicParser?: MusicParser;
  /** Template engine. Default: default templates. */
  templateEngine?: TemplateEngine;
  /** File renamer. Default `new FileRenamer()`. */
  fileRenamer?: FileRenamer;
  /** Associated-file handling. Default: enabled, all types. */
  associatedFilesSettings?: AssociatedFilesSettings;
  /** Conflict strategy. Default "skip". */
  conflictStrategy?: ConflictStrategy;
  /**
   * Chooses among multiple results. Without one, the first result is used.
   * Within one fetch it is asked each question once: a later file with the
   * same list of options reuses the earlier answer, and music files in the
   * same folder reuse the album already chosen.
   */
  selectionCallback?: SelectionCallback;
  /**
   * Before asking about several movies, take the only one with the file's
   * title and year ("exact_match", see `findExactMatch`). An earlier answer
   * to the same question still wins. Default false.
   */
  pickExactMatch?: boolean;
  /**
   * Metadata requests in flight at once during `fetchMetadata`. Default
   * `DEFAULT_FETCH_CONCURRENCY` (6).
   */
  fetchConcurrency?: number;
  /** Music files whose tags are read at once in `parseFiles`. Default 8. */
  parseConcurrency?: number;
}

/**
 * Default number of metadata requests in flight at once. Six keeps a batch
 * well under TMDB's limit of about 50 requests per second per IP (six at a
 * time with typical 100-200 ms responses is 30-60 per second at most before
 * the cache and in-flight sharing take most of them), matches the
 * connections a browser opens per host, and already hides most latency.
 * MusicBrainz is unaffected: its client sends one request per second.
 */
export const DEFAULT_FETCH_CONCURRENCY = 6;

/** Default number of music files whose tags are read at once. */
export const DEFAULT_PARSE_CONCURRENCY = 8;

export interface FetchOptions {
  /** Treat every non-music file as this media type. */
  forceType?: MediaType;
  /**
   * Called as files finish, in file order: `current` counts 1 to `total`.
   * Never called while the selection callback is waiting for an answer.
   */
  progressCallback?: ProgressCallback;
  /** Aborting stops new requests and rejects with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Do not wait for MusicBrainz to confirm complete music tags. The check
   * never changes a file's new name, only "verified" or "unverified", so
   * these files are returned as "checking"; `checkTags` finishes them.
   */
  deferTagChecks?: boolean;
  /** See `FileFoundCallback`. */
  onFileFound?: FileFoundCallback;
  /**
   * Files looked up before: a question answered (or skipped) for one of them
   * is not asked again. A file whose match was corrected since does not
   * count, as the correction says the answer was wrong.
   */
  answered?: readonly PlannedMediaFile[];
}

export interface CheckTagsOptions {
  /** Called after each file gets its final status. */
  onChecked?: (mediaFile: PlannedMediaFile) => void;
  /** Aborting stops new requests and rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * Called with a copy of each file as soon as its own lookup ends, in any
 * order, while others still run; never after the fetch was aborted. For
 * display only: the files themselves are still updated together at the end,
 * and an error thrown here is ignored.
 */
export type FileFoundCallback = (index: number, mediaFile: PlannedMediaFile) => void;

export interface ProcessOptions {
  /** Treat every non-music file as this media type. */
  forceType?: MediaType;
  /** Put renamed files here instead of next to the originals. */
  destinationDir?: string | DestinationDirResolver;
  progressCallback?: ProcessProgressCallback;
  signal?: AbortSignal;
  /** See `FetchOptions.deferTagChecks`. */
  deferTagChecks?: boolean;
  /** See `FileFoundCallback`. */
  onFileFound?: FileFoundCallback;
  /** See `FetchOptions.answered`. */
  answered?: readonly PlannedMediaFile[];
}

// ---------------------------------------------------------------------------
// Null providers (Python CLI/GUI "Dummy" providers)
// ---------------------------------------------------------------------------

/** A movie provider that finds nothing (used when no movie provider is configured). */
export class NullMovieProvider implements MovieProvider {
  async searchMovie(): Promise<Movie[]> {
    return [];
  }
  async getMovie(): Promise<undefined> {
    return undefined;
  }
}

/** A TV provider that finds nothing (used when no TV provider is configured). */
export class NullTVProvider implements TVProvider {
  async searchShow(): Promise<TVShow[]> {
    return [];
  }
  async getShow(): Promise<undefined> {
    return undefined;
  }
  async getEpisode(): Promise<undefined> {
    return undefined;
  }
}

/** A music provider that finds nothing (used when MusicBrainz is not selected). */
export class NullMusicProvider implements MusicProvider {
  async searchRecording(): Promise<Track[]> {
    return [];
  }
  async searchRelease(): Promise<never[]> {
    return [];
  }
  async getRecording(): Promise<undefined> {
    return undefined;
  }
  async getRelease(): Promise<undefined> {
    return undefined;
  }
}

/** True for the providers above. */
export function isNullProvider(provider: unknown): boolean {
  return (
    provider instanceof NullMovieProvider ||
    provider instanceof NullTVProvider ||
    provider instanceof NullMusicProvider
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Error messages set by `FileRenamer.execute` for skipped operations. */
const RENAMER_SKIP_REASONS: Record<string, SkipReason> = {
  "Source and destination are the same": "same_path",
  "Would overwrite existing file": "would_overwrite",
  [BATCH_OVERWRITE_MESSAGE]: "would_overwrite",
  [CROSS_DEVICE_LINK_MESSAGE]: "cross_device_link",
  [LINK_UNSUPPORTED_MESSAGE]: "link_unsupported",
};

export const NO_MATCH_MESSAGE = "No metadata match found";
export const UNKNOWN_METADATA_MESSAGE = "Unknown metadata type";
export const DUPLICATE_DESTINATION_MESSAGE =
  "Another file in this batch has the same destination";

/** Describe an error thrown by a metadata provider. */
export function describeLookupError(error: unknown): LookupErrorInfo {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "Error";
  let kind: LookupErrorKind = "other";
  if (error instanceof AuthenticationError) kind = "authentication";
  else if (error instanceof RateLimitError) kind = "rate_limit";
  else if (error instanceof EpisodeOrderUnavailableError) kind = "order_unavailable";
  else if (error instanceof ProviderError) kind = "provider";
  return { kind, name, message };
}

const FEATURED_PATTERN = /\s*\((?:feat\.?|ft\.?|with|featuring)\s+[^)]+\)/giu;

/** Remove featured-artist suffixes such as "(feat. X)" from a title, for searching. */
export function cleanTitleForSearch(title: string): string {
  return title.replace(FEATURED_PATTERN, "").trim();
}

/** Normalize text for fuzzy track comparison (Python `_verify_track_match.normalize`). */
function normalizeForMatch(text: string): string {
  let t = text.toLowerCase().trim();
  t = t.replace(FEATURED_PATTERN, "");
  t = t.replace(/^the\s+/u, "");
  t = t.replace(/[^\p{L}\p{N}\p{M}_\s]/gu, "");
  t = t.replace(/\s+/gu, " ");
  return t.trim();
}

/**
 * True when any provider result matches the parsed tags: same artist and
 * same title (or one title contains the other), after normalizing case,
 * punctuation, a leading "The", and featured-artist suffixes.
 */
export function verifyTrackMatch(parsed: ParsedMusicInfo, tracks: readonly Track[]): boolean {
  if (tracks.length === 0) return false;
  const parsedTitle = normalizeForMatch(parsed.title ?? "");
  const parsedArtist = normalizeForMatch(parsed.artist ?? "");

  return tracks.some((track) => {
    const trackTitle = normalizeForMatch(track.title);
    const trackArtist = normalizeForMatch(track.artist ? track.artist.name : "");
    const artistMatch = parsedArtist === trackArtist;
    const titleMatch =
      parsedTitle === trackTitle ||
      (parsedTitle !== "" &&
        trackTitle !== "" &&
        (trackTitle.includes(parsedTitle) || parsedTitle.includes(trackTitle)));
    return titleMatch && artistMatch;
  });
}

/** Wraps an error thrown by the selection callback so it is not mistaken for a lookup failure. */
class SelectionCallbackFailure {
  constructor(readonly cause: unknown) {}
}

/** What one file's lookup produced; applied to the file when the whole fetch succeeds. */
interface LookupOutcome {
  matchedMetadata?: PlannedMediaFile["matchedMetadata"];
  lookupError?: LookupErrorInfo;
  selectionSkipped?: true;
  question?: AnsweredQuestion;
  /** MusicBrainz could not be asked, so the tags were used unchecked. */
  unchecked?: true;
}

/** The question a file raised, and its answer. */
interface AnsweredQuestion {
  options: string;
  answer: number | undefined;
  /** The recording chosen, for the album it is on. */
  track?: Track;
}

/** Kept beside the files, so plans sent to a window or saved do not carry it. */
const questions = new WeakMap<PlannedMediaFile, AnsweredQuestion>();
const unchecked = new WeakSet<PlannedMediaFile>();

/** True when looking the file up again may help: nothing was found or a provider failed, and the user did not decide on it. */
export function wantsRetry(file: PlannedMediaFile): boolean {
  if (file.correction || file.selectionSkipped) return false;
  return !file.matchedMetadata || unchecked.has(file);
}

/** Replace what an earlier lookup or correction left on the file with this outcome. */
function applyOutcome(mediaFile: PlannedMediaFile, out: LookupOutcome): void {
  delete mediaFile.matchedMetadata;
  delete mediaFile.correction;
  delete mediaFile.lookupError;
  delete mediaFile.selectionSkipped;
  if (out.matchedMetadata) mediaFile.matchedMetadata = out.matchedMetadata;
  if (out.lookupError) mediaFile.lookupError = out.lookupError;
  if (out.selectionSkipped) mediaFile.selectionSkipped = true;
}

/**
 * Shared state of one `fetchMetadata` run.
 *
 * Network work runs concurrently through `net`. Anything that reads or
 * changes the selection memory (and so may ask the user) runs inside
 * `decide`, which runs files one at a time, in file order: file i decides
 * only after files 0..i-1 have decided or passed the point where they
 * would. So questions are asked one at a time, in file order, and the
 * answers reused exactly as they were when files were fetched one by one.
 */
interface FetchRun {
  memory: SelectionMemory;
  signal: AbortSignal;
  progress: OrderedProgress;
  /** Run a network step when a slot is free (never starts after abort). */
  net<T>(task: () => Promise<T>): Promise<T>;
  /**
   * `net` for a step whose requests files with the same `key` share: the
   * first file goes ahead, and the others ask for a slot only once it is
   * done (or failed), when the answer is in memory or in the cache. Files
   * that only wait then leave the slots to files that need other requests.
   */
  netAfterFirst<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Run `step` in file order (see above). Every file must call it, or `pass`, exactly once. */
  decide<T>(index: number, step: () => Promise<T>): Promise<T>;
  /** Mark that file `index` will not decide, so later files need not wait for it. */
  pass(index: number): void;
  /** Album verification shared by the files of one album (see `albumGroupKey`). */
  albumChecks: Map<string, Promise<AlbumCheck>>;
  /** How many files with complete tags share each album key. */
  albumSizes: Map<string, number>;
  /** Leave complete tags "checking" (see `FetchOptions.deferTagChecks`). */
  deferTagChecks: boolean;
}

/** Tracks of the album found for a group of files, or why there are none. */
type AlbumCheck =
  | { kind: "tracks"; tracks: Track[] }
  | { kind: "not_found" }
  | { kind: "failed" };

/** Album grouping key for complete tags: normalized artist and album. */
function albumGroupKey(parsed: ParsedMusicInfo): string {
  return `${normalizeForMatch(parsed.artist ?? "")}\u0000${normalizeForMatch(parsed.album ?? "")}`;
}

/**
 * The tracks of an album's track list that the tags name: the same
 * normalized title (exactly, not by containment) and an artist that matches
 * as in `verifyTrackMatch`. Stricter than the per-track search on purpose.
 */
export function tracksNamedByTags(parsed: ParsedMusicInfo, tracks: readonly Track[]): Track[] {
  const title = normalizeForMatch(parsed.title ?? "");
  if (title === "") return [];
  return tracks.filter((track) => normalizeForMatch(track.title) === title && verifyTrackMatch(parsed, [track]));
}

/** False when a file's own tags name a different album than the one chosen for its folder. */
export function tagsAllowAlbum(parsedAlbum: string | undefined, albumTitle: string): boolean {
  return !parsedAlbum || normalizeForMatch(parsedAlbum) === normalizeForMatch(albumTitle);
}

/**
 * What the user answered during one `fetchMetadata` run, so the same
 * question is asked only once:
 *
 * - **Same candidates, same answer.** When a later file produces exactly
 *   the same list of options (every episode of one show, or two copies of a
 *   movie), the earlier answer is reused, including "skip".
 * - **Same folder, same album.** Tracks of one album each produce a
 *   different list, but the answer is really "which album". Once the user
 *   picks a track, later files in the same folder take the option on that
 *   album without asking.
 */
class SelectionMemory {
  private readonly answers = new Map<string, number | undefined>();
  private readonly albumByDir = new Map<string, { key: string; title: string }>();

  /** Starts with the answers given for `files` (see `FetchOptions.answered`). */
  constructor(files: readonly PlannedMediaFile[] = []) {
    for (const file of files) {
      const question = questions.get(file);
      if (!question || file.correction?.match) continue;
      this.answers.set(question.options, question.answer);
      if (question.track) this.rememberAlbum(path.dirname(file.path), question.track);
    }
  }

  static optionsKey(options: readonly SelectableOption[]): string {
    return options.map((option) => `${option.kind}:${option.id}`).join("|");
  }

  private static albumKey(album: Album): string {
    return `${normalizeForMatch(album.title)}\u0000${normalizeForMatch(album.artist.name)}`;
  }

  /** The earlier answer to this exact list of options, if it was asked before. */
  recall(options: readonly SelectableOption[]): { answer: number | undefined } | undefined {
    const key = SelectionMemory.optionsKey(options);
    return this.answers.has(key) ? { answer: this.answers.get(key) } : undefined;
  }

  remember(options: readonly SelectableOption[], answer: number | undefined): void {
    this.answers.set(SelectionMemory.optionsKey(options), answer);
  }

  /** Remember the album the user chose for the files in `dir`. */
  rememberAlbum(dir: string, track: Track): void {
    if (!track.album) return;
    this.albumByDir.set(path.normalize(dir), {
      key: SelectionMemory.albumKey(track.album),
      title: track.album.title,
    });
  }

  /**
   * The index of the option on the album already chosen for `dir`, or -1.
   * A file whose own tags name a different album is never matched this way.
   */
  findOnChosenAlbum(dir: string, tracks: readonly Track[], parsedAlbum: string | undefined): number {
    const chosen = this.albumByDir.get(path.normalize(dir));
    if (!chosen) return -1;
    if (!tagsAllowAlbum(parsedAlbum, chosen.title)) return -1;
    return tracks.findIndex(
      (track) => track.album !== undefined && SelectionMemory.albumKey(track.album) === chosen.key,
    );
  }
}

function isValidIndex(index: SelectionResult, length: number): index is number {
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < length;
}

/** Operations whose names no other file of their plan asked for (kept beside them: plans are sent to a window). */
const uncontested = new WeakSet<PlannedOperation>();

/**
 * True when the rest of a plan is certain to stay the same without
 * `operation`: files affect each other only by asking for a name that an
 * earlier one has, and nobody asked for this one's names.
 */
export function canLeavePlan(operation: PlannedOperation): boolean {
  return uncontested.has(operation);
}

/** The names a plan has given out so far, and to which file. */
class ReservedNames {
  private readonly owners = new Map<string, PlannedMediaFile>();
  /** Files with a name that another file asked for as well. */
  readonly contested = new Set<PlannedMediaFile>();

  /** True when `name` is given out; `file` is the one asking. */
  taken(name: string, file: PlannedMediaFile): boolean {
    const owner = this.owners.get(path.normalize(name));
    if (owner && owner !== file) this.contested.add(owner);
    return owner !== undefined;
  }

  add(name: string, file: PlannedMediaFile): void {
    this.owners.set(path.normalize(name), file);
  }
}

function samePath(a: string, b: string): boolean {
  return path.normalize(a) === path.normalize(b);
}

/** The folder `file` is in, equal for spellings that may be the same folder (case, Unicode form). */
function folderKey(file: string): string {
  return path.dirname(path.normalize(file)).normalize("NFC").toLowerCase();
}

// ---------------------------------------------------------------------------
// RenameService
// ---------------------------------------------------------------------------

export class RenameService {
  readonly parser: FilenameParser;
  readonly movieProvider: MovieProvider;
  readonly tvProvider: TVProvider;
  readonly musicProvider: MusicProvider | undefined;
  readonly musicParser: MusicParser;
  readonly templateEngine: TemplateEngine;
  readonly fileRenamer: FileRenamer;
  readonly associatedFilesSettings: AssociatedFilesSettings;
  readonly conflictStrategy: ConflictStrategy;
  /** May be replaced between runs. */
  selectionCallback: SelectionCallback | undefined;
  readonly pickExactMatch: boolean;
  readonly fetchConcurrency: number;
  readonly parseConcurrency: number;

  constructor(options: RenameServiceOptions = {}) {
    this.parser = options.parser ?? createParser();
    this.movieProvider = options.movieProvider ?? new NullMovieProvider();
    this.tvProvider = options.tvProvider ?? new NullTVProvider();
    this.musicProvider = options.musicProvider;
    this.musicParser = options.musicParser ?? createMusicParser();
    this.templateEngine = options.templateEngine ?? new TemplateEngine();
    this.fileRenamer = options.fileRenamer ?? new FileRenamer();
    this.associatedFilesSettings = options.associatedFilesSettings ?? {
      enabled: true,
      subtitles: true,
      nfo: true,
      images: true,
    };
    this.conflictStrategy = options.conflictStrategy ?? "skip";
    this.selectionCallback = options.selectionCallback;
    this.pickExactMatch = options.pickExactMatch ?? false;
    this.fetchConcurrency = options.fetchConcurrency ?? DEFAULT_FETCH_CONCURRENCY;
    this.parseConcurrency = options.parseConcurrency ?? DEFAULT_PARSE_CONCURRENCY;
  }

  /** Scan a directory for media files (see `scanDirectory`). */
  scanDirectory(directory: string, options: ScanOptions = {}): Promise<string[]> {
    return scanDirectory(directory, options);
  }

  /**
   * Parse filenames (and, for music files, tags). Music files by extension
   * are always given media type "music", whatever the filename parser says
   * (it often reads "01 - Title" as a TV episode).
   *
   * On abort this rejects at once. Tag reads already started finish in the
   * background; their results and progress are dropped.
   */
  async parseFiles(
    paths: readonly string[],
    progressCallback?: ProgressCallback,
    signal?: AbortSignal,
  ): Promise<PlannedMediaFile[]> {
    const progress = new OrderedProgress(paths.length, (current, total, message) => {
      if (!signal?.aborted) progressCallback?.(current, total, message);
    });
    // Tags are read concurrently; the result and the progress keep input order.
    const parsing = mapConcurrent(paths, this.parseConcurrency, async (filePath, i) => {
      signal?.throwIfAborted();
      const name = path.basename(filePath);
      let parsedInfo = this.parser.parse(name);
      let parsedMusicInfo: ParsedMusicInfo | undefined;
      if (isMusicFile(filePath)) {
        parsedMusicInfo = await this.musicParser.parse(filePath);
        parsedInfo = { ...parsedInfo, mediaType: "music" };
      }

      const file: PlannedMediaFile = { path: filePath, parsedInfo };
      if (parsedMusicInfo) file.parsedMusicInfo = parsedMusicInfo;
      progress.complete(i, `Parsing: ${name}`);
      return file;
    });
    return abortable(parsing, signal);
  }

  /**
   * Fetch metadata for media files from the providers. Files are updated in
   * place (`matchedMetadata`, or `lookupError` when a provider throws) and
   * the same array is returned. A provider error affects only its own file.
   *
   * The media type is the file's parsed type, or `forceType` when given;
   * music files (by extension) always use the music flow.
   *
   * Lookups run concurrently (`fetchConcurrency` requests at a time), but
   * the result does not depend on which response arrives first: questions
   * go to the selection callback one at a time, in file order, and progress
   * is reported in file order. Files are updated only when the whole fetch
   * succeeds; on abort or a selection callback error they are left as they
   * were.
   */
  async fetchMetadata<T extends PlannedMediaFile>(
    mediaFiles: T[],
    options: FetchOptions = {},
  ): Promise<T[]> {
    const { forceType, progressCallback, signal, answered, deferTagChecks, onFileFound } = options;
    signal?.throwIfAborted();

    // Aborted by the caller's signal, or by a selection callback error.
    const stop = new AbortController();
    const onAbort = (): void => stop.abort(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    const run = this.createFetchRun(mediaFiles, stop.signal, { progressCallback, answered, deferTagChecks });
    const outcomes = new Array<LookupOutcome>(mediaFiles.length);

    const lookup = async (mediaFile: T, index: number): Promise<void> => {
      const mediaType: MediaType = isMusicFile(mediaFile.path)
        ? "music"
        : (forceType ?? mediaFile.parsedInfo.mediaType);
      const out: LookupOutcome = {};
      try {
        if (mediaType === "movie") await this.fetchMovieMetadata(mediaFile, out, index, run);
        else if (mediaType === "tv_episode") await this.fetchTVMetadata(mediaFile, out, index, run);
        else if (mediaType === "music") await this.fetchMusicMetadata(mediaFile, out, index, run);
      } catch (error) {
        if (error instanceof SelectionCallbackFailure) {
          stop.abort(error.cause);
          throw error.cause;
        }
        if (stop.signal.aborted) throw stop.signal.reason;
        out.lookupError = describeLookupError(error);
      } finally {
        // Files that never reached a decision must not hold up later files.
        run.pass(index);
      }
      outcomes[index] = out;
      if (onFileFound && !stop.signal.aborted) {
        const found: PlannedMediaFile = { ...mediaFile };
        applyOutcome(found, out);
        try {
          onFileFound(index, found);
        } catch {
          // Display only: the fetch goes on.
        }
      }
      run.progress.complete(index, `Fetching: ${mediaFile.parsedInfo.title}`);
    };

    try {
      await abortable(Promise.all(mediaFiles.map(lookup)), stop.signal);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    for (const [i, mediaFile] of mediaFiles.entries()) {
      const out = outcomes[i]!;
      applyOutcome(mediaFile, out);
      questions.delete(mediaFile);
      if (out.question) questions.set(mediaFile, out.question);
      if (out.unchecked) unchecked.add(mediaFile);
      else unchecked.delete(mediaFile);
    }
    return mediaFiles;
  }

  private createFetchRun(
    mediaFiles: readonly PlannedMediaFile[],
    signal: AbortSignal,
    {
      progressCallback,
      answered,
      deferTagChecks = false,
      concurrency = this.fetchConcurrency,
    }: Pick<FetchOptions, "progressCallback" | "answered" | "deferTagChecks"> & { concurrency?: number } = {},
  ): FetchRun {
    const limiter = new Limiter(concurrency);

    // turnDone[i] resolves once files 0..i have each decided or passed;
    // file i decides after turnDone[i - 1]. release[i] marks file i's part.
    const release: Array<() => void> = [];
    const turnDone: Promise<void>[] = [];
    let previous: Promise<void> = Promise.resolve();
    for (let i = 0; i < mediaFiles.length; i++) {
      const own = new Promise<void>((resolve) => release.push(resolve));
      previous = Promise.all([previous, own]).then(() => undefined);
      turnDone.push(previous);
    }

    const albumSizes = new Map<string, number>();
    if (this.musicProvider?.getReleaseTracks) {
      for (const file of mediaFiles) {
        const parsed = file.parsedMusicInfo;
        if (!isMusicFile(file.path) || !parsed || !isMusicInfoComplete(parsed)) continue;
        const key = albumGroupKey(parsed);
        albumSizes.set(key, (albumSizes.get(key) ?? 0) + 1);
      }
    }

    const net: FetchRun["net"] = (task) => limiter.run(task, signal);
    const firsts = new Map<string, Promise<unknown>>();
    return {
      memory: new SelectionMemory(answered),
      signal,
      progress: new OrderedProgress(mediaFiles.length, progressCallback),
      net,
      netAfterFirst: async (key, task) => {
        const first = firsts.get(key);
        if (first) {
          await first.catch(() => undefined);
          return net(task);
        }
        const own = net(task);
        firsts.set(key, own);
        return own;
      },
      decide: async (index, step) => {
        try {
          if (index > 0) await abortable(turnDone[index - 1]!, signal);
          signal.throwIfAborted();
          return await step();
        } finally {
          release[index]!();
        }
      },
      pass: (index) => release[index]!(),
      albumChecks: new Map(),
      albumSizes,
      // Without a music service there is nothing to wait for.
      deferTagChecks: deferTagChecks && this.musicProvider !== undefined && !isNullProvider(this.musicProvider),
    };
  }

  /**
   * Finish the checks `deferTagChecks` left out: every "checking" file
   * becomes "verified" or "unverified", with the same requests and results
   * as without it. Pass all files of the plan at once, so the tracks of an
   * album are checked together. A match the user changed meanwhile is kept.
   * One check runs at a time, so other music lookups never wait behind a
   * long line of them.
   */
  async checkTags(
    mediaFiles: readonly PlannedMediaFile[],
    { onChecked, signal = new AbortController().signal }: CheckTagsOptions = {},
  ): Promise<void> {
    signal.throwIfAborted();
    const files = mediaFiles.filter((file) => file.matchedMetadata?.verificationStatus === "checking");
    const run = this.createFetchRun(files, signal, { concurrency: 1 });
    await abortable(
      Promise.all(
        files.map(async (file) => {
          const out: LookupOutcome = {};
          const verificationStatus = await this.verifyTags(file.parsedMusicInfo!, out, run);
          signal.throwIfAborted();
          if (file.matchedMetadata?.verificationStatus !== "checking") return;
          file.matchedMetadata = { ...file.matchedMetadata, verificationStatus };
          if (out.unchecked) unchecked.add(file);
          onChecked?.(file);
        }),
      ),
      signal,
    );
  }

  /**
   * Ask the selection callback, keeping its errors apart from provider
   * errors. A question already answered in this run (the same list of
   * options) is not asked again: the earlier answer, or skip, is reused.
   * Must run inside `run.decide`. Progress is held while the callback waits,
   * so a front end's prompt is never drawn over.
   */
  private async select(
    options: SelectableOption[],
    mediaFile: PlannedMediaFile,
    out: LookupOutcome,
    run: FetchRun,
  ): Promise<number | undefined> {
    const earlier = run.memory.recall(options);
    if (earlier) {
      out.question = { options: SelectionMemory.optionsKey(options), answer: earlier.answer };
      return earlier.answer;
    }

    let answer: SelectionResult;
    run.progress.hold();
    try {
      answer = await this.selectionCallback!(options, mediaFileName(mediaFile), { path: mediaFile.path });
    } catch (error) {
      throw new SelectionCallbackFailure(error);
    } finally {
      run.progress.release();
    }
    const chosen = isValidIndex(answer, options.length) ? answer : undefined;
    run.memory.remember(options, chosen);
    out.question = { options: SelectionMemory.optionsKey(options), answer: chosen };
    return chosen;
  }

  private async fetchMovieMetadata(
    mediaFile: PlannedMediaFile,
    out: LookupOutcome,
    index: number,
    run: FetchRun,
  ): Promise<void> {
    const parsed = mediaFile.parsedInfo;
    const movies = await run.net(() => this.movieProvider.searchMovie(parsed.title, parsed.year));
    if (movies.length === 0) return;

    if (movies.length === 1 || !this.selectionCallback) {
      out.matchedMetadata = { ...movies[0]!, verificationStatus: "auto_matched" };
      return;
    }

    const choice = await run.decide(index, async () => {
      if (this.pickExactMatch && !run.memory.recall(movies)) {
        const exact = findExactMatch(parsed, movies);
        if (exact !== -1) {
          out.matchedMetadata = { ...movies[exact]!, verificationStatus: "exact_match" };
          return undefined;
        }
      }
      return this.select(movies, mediaFile, out, run);
    });
    if (out.matchedMetadata) return;
    if (isValidIndex(choice, movies.length)) {
      out.matchedMetadata = { ...movies[choice]!, verificationStatus: "manual_selection" };
    } else {
      out.selectionSkipped = true;
    }
  }

  private async fetchTVMetadata(
    mediaFile: PlannedMediaFile,
    out: LookupOutcome,
    index: number,
    run: FetchRun,
  ): Promise<void> {
    const parsed = mediaFile.parsedInfo;
    // The Python searched first and then gave up; checking first saves a request.
    // Besides season and episode, a file may name several episodes, an air
    // date, or an absolute number (see episodeLookup.ts).
    const target = episodeTarget(parsed);
    if (!target) return;

    const shows = await run.netAfterFirst(JSON.stringify([parsed.title, parsed.year]), () =>
      this.tvProvider.searchShow(parsed.title, parsed.year),
    );
    if (shows.length === 0) return;

    let selected: TVShow | undefined;
    let userSelected = false;
    if (shows.length === 1 || !this.selectionCallback) {
      selected = shows[0];
      run.pass(index);
    } else {
      const choice = await run.decide(index, () => this.select(shows, mediaFile, out, run));
      if (isValidIndex(choice, shows.length)) {
        selected = shows[choice];
        userSelected = true;
      } else {
        out.selectionSkipped = true;
      }
    }
    if (!selected) return;

    const showId = selected.id;
    const lookup = () => lookupEpisode(this.tvProvider, showId, target, run.signal);
    const episode = await (target.kind === "numbered"
      ? run.netAfterFirst(`${showId}:${target.season}`, lookup)
      : run.net(lookup));
    if (episode) {
      out.matchedMetadata = {
        ...episode,
        verificationStatus: userSelected ? "manual_selection" : "auto_matched",
      };
    }
  }

  /**
   * Tag-first music flow:
   * 1. Complete tags: check them against MusicBrainz; the track is built
   *    from the tags as "verified" or "unverified" (also "unverified" when
   *    the lookup fails or there is no provider). When several files share
   *    an album (same artist and album tags), the album is looked up once
   *    (a release search and one release lookup with its tracks) and each
   *    file is checked against its track list; a file the list does not
   *    confirm falls back to its own recording search. With
   *    `deferTagChecks` this is left to `checkTags`.
   * 2. Incomplete tags: search MusicBrainz and use the result
   *    ("from_provider"), falling back to the partial tags ("unverified").
   */
  private async fetchMusicMetadata(
    mediaFile: PlannedMediaFile,
    out: LookupOutcome,
    index: number,
    run: FetchRun,
  ): Promise<void> {
    const parsed = mediaFile.parsedMusicInfo;
    if (!parsed) return;

    if (!isMusicInfoComplete(parsed)) {
      await this.fetchMusicMetadataFromProvider(mediaFile, parsed, out, index, run);
      return;
    }

    const status = run.deferTagChecks ? "checking" : await this.verifyTags(parsed, out, run);
    out.matchedMetadata = trackFromParsedInfo(parsed, status);
  }

  /** "verified" when MusicBrainz confirms complete tags, else "unverified". */
  private async verifyTags(
    parsed: ParsedMusicInfo,
    out: LookupOutcome,
    run: FetchRun,
  ): Promise<"verified" | "unverified"> {
    const provider = this.musicProvider;
    if (!provider) return "unverified";

    const key = albumGroupKey(parsed);
    if ((run.albumSizes.get(key) ?? 0) >= 2) {
      const album = await this.checkAlbum(key, parsed, run);
      if (album.kind === "failed") {
        out.unchecked = true;
        return "unverified";
      }
      if (album.kind === "tracks" && tracksNamedByTags(parsed, album.tracks).length > 0) return "verified";
    }

    try {
      const tracks = await run.net(() =>
        provider.searchRecording(cleanTitleForSearch(parsed.title ?? ""), parsed.artist, parsed.album),
      );
      return verifyTrackMatch(parsed, tracks) ? "verified" : "unverified";
    } catch (error) {
      if (run.signal.aborted) throw error;
      // Network or API problem: keep the tags, unverified.
      out.unchecked = true;
      return "unverified";
    }
  }

  /**
   * Look up the album named by complete tags, once per album per run: a
   * release search, then the track list of the first release whose title
   * and artist match the tags.
   */
  private checkAlbum(key: string, parsed: ParsedMusicInfo, run: FetchRun): Promise<AlbumCheck> {
    const existing = run.albumChecks.get(key);
    if (existing) return existing;

    const provider = this.musicProvider!;
    const albumTitle = normalizeForMatch(parsed.album ?? "");
    const artist = normalizeForMatch(parsed.artist ?? "");
    const check = run
      .net(async (): Promise<AlbumCheck> => {
        const releases = await provider.searchRelease(parsed.album ?? "", parsed.artist);
        const release = releases.find(
          (r) => normalizeForMatch(r.title) === albumTitle && normalizeForMatch(r.artist.name) === artist,
        );
        if (!release) return { kind: "not_found" };
        run.signal.throwIfAborted();
        const tracks = await provider.getReleaseTracks!(release.id);
        return { kind: "tracks", tracks };
      })
      .catch((error: unknown): AlbumCheck => {
        if (run.signal.aborted) throw error;
        return { kind: "failed" };
      });
    run.albumChecks.set(key, check);
    return check;
  }

  private async fetchMusicMetadataFromProvider(
    mediaFile: PlannedMediaFile,
    parsed: ParsedMusicInfo,
    out: LookupOutcome,
    index: number,
    run: FetchRun,
  ): Promise<void> {
    const provider = this.musicProvider;
    if (!provider) return;
    const title = parsed.title ?? "";
    if (!title) return;

    let tracks: Track[];
    try {
      tracks = await run.net(() => provider.searchRecording(title, parsed.artist, parsed.album));
    } catch (error) {
      if (run.signal.aborted) throw error;
      out.unchecked = true;
      out.matchedMetadata = trackFromParsedInfo(parsed, "unverified");
      return;
    }

    if (tracks.length === 0) {
      out.matchedMetadata = trackFromParsedInfo(parsed, "unverified");
      return;
    }

    if (tracks.length === 1 || !this.selectionCallback) {
      out.matchedMetadata = { ...tracks[0]!, verificationStatus: "from_provider" };
      return;
    }

    await run.decide(index, async () => {
      // Tracks of one album each return a different list, but the question
      // is the same ("which album?"): reuse the album chosen for this folder.
      const dir = path.dirname(mediaFile.path);
      const onChosenAlbum = run.memory.findOnChosenAlbum(dir, tracks, parsed.album);
      if (onChosenAlbum >= 0) {
        out.matchedMetadata = { ...tracks[onChosenAlbum]!, verificationStatus: "from_provider" };
        return;
      }

      const choice = await this.select(tracks, mediaFile, out, run);
      if (isValidIndex(choice, tracks.length)) {
        out.matchedMetadata = { ...tracks[choice]!, verificationStatus: "from_provider" };
        run.memory.rememberAlbum(dir, tracks[choice]!);
        out.question!.track = tracks[choice]!;
      } else {
        out.selectionSkipped = true;
      }
    });
  }

  /**
   * Pick the destination for `source` (`mediaFile`'s own path or an
   * associated file's), applying the conflict strategy
   * against both the disk and destinations already planned in this batch.
   * Returns undefined when the destination duplicates an earlier one and
   * the strategy cannot version it.
   */
  private async resolveDestination(
    source: string,
    desired: string,
    reserved: ReservedNames,
    mediaFile: PlannedMediaFile,
    listed: AssociatedFileFinder,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const onDisk = async (p: string) => !(await listed.surelyFree(p, source)) && (await nameSeemsTaken(p, signal));
    const taken = (p: string) => reserved.taken(p, mediaFile);
    let result = desired;

    if (this.conflictStrategy === "auto_version") {
      // A file that already has its target name (exactly, or differing only in
      // case on a case-insensitive volume) is not a conflict with itself.
      const isItself = samePath(source, desired) || (await seemsCaseOnlyRename(source, desired, signal));
      if (taken(desired) || (!isItself && (await onDisk(desired)))) {
        const parent = path.dirname(desired);
        const stem = pathStem(desired);
        const suffix = pathSuffix(desired);
        for (let version = 1; ; version++) {
          if (version > 1000) {
            throw new Error(`Could not find available path after 1000 attempts: ${desired}`);
          }
          const candidate = path.join(parent, `${stem} (${version})${suffix}`);
          if (!taken(candidate) && !(await onDisk(candidate))) {
            result = candidate;
            break;
          }
        }
      }
    } else if (taken(desired)) {
      return undefined;
    }

    reserved.add(result, mediaFile);
    return result;
  }

  /** The associated files the last plan found, by media file. */
  private lastFound: ReadonlyMap<PlannedMediaFile, AssociatedFile[]> = new Map();

  /**
   * The folders a plan after a correction reads again (see
   * `PreviewOptions.corrected`); undefined when it has to read all of them.
   */
  private async foldersToReread(
    corrected: readonly PlannedOperation[],
    destinationDir?: string | DestinationDirResolver,
  ): Promise<ReadonlySet<string> | undefined> {
    // The other strategies and hard links ask the disk about every file anyway.
    if (this.conflictStrategy !== "skip" || this.fileRenamer.transferMode === "hardlink") return undefined;
    const renamed = await this.generatePreview(corrected.map((op) => op.mediaFile), destinationDir, { nameOnly: true });
    return new Set([...corrected, ...renamed].flatMap((op) => [folderKey(op.source), folderKey(op.destination)]));
  }

  /**
   * Plan rename operations. Files without a match (or whose lookup failed,
   * or whose template fails to render) become "skipped" operations whose
   * destination is the source, so they stay visible. Duplicate destinations
   * keep their intended path so callers can identify every competing file.
   *
   * @param destinationDir Put renamed files here (one folder, or one per
   *   file); default: next to the original.
   * @param options.signal Stops planning; the promise then rejects with the
   *   signal's reason.
   */
  async generatePreview(
    mediaFiles: readonly PlannedMediaFile[],
    destinationDir?: string | DestinationDirResolver,
    { corrected, nameOnly = false, signal }: PreviewOptions = {},
  ): Promise<PlannedOperation[]> {
    const operations: PlannedOperation[] = [];
    const reserved = new ReservedNames();
    // Lists each folder once for the whole plan (same results as findAssociatedFiles).
    const associatedFinder = new AssociatedFileFinder(signal);
    const reread = corrected && (await this.foldersToReread(corrected, destinationDir));
    const found = new Map<PlannedMediaFile, AssociatedFile[]>();

    const skipped = (
      mediaFile: PlannedMediaFile,
      skipReason: SkipReason,
      errorMessage: string,
      destination = mediaFile.path,
    ): PlannedOperation => {
      const op: PlannedOperation = {
        ...createRenameOperation({
          source: mediaFile.path,
          destination,
          mediaFile,
          status: "skipped",
          errorMessage,
        }),
        skipReason,
      };
      if (mediaFile.lookupError) op.lookupError = mediaFile.lookupError;
      return op;
    };

    for (const [i, mediaFile] of mediaFiles.entries()) {
      // Files that keep what is known leave nothing to wait for: let other work in between.
      if (reread && i % 100 === 99) await setImmediate();
      const metadata = mediaFile.matchedMetadata;
      if (!metadata) {
        operations.push(
          mediaFile.lookupError
            ? skipped(mediaFile, "lookup_failed", mediaFile.lookupError.message)
            : skipped(mediaFile, "no_match", NO_MATCH_MESSAGE),
        );
        continue;
      }

      const parsed = mediaFile.parsedInfo;
      const extraContext: TemplateContext = {
        quality: parsed.quality,
        source: parsed.source,
        codec: parsed.codec,
        group: parsed.group,
        edition: parsed.edition,
        audio_codec: parsed.audioCodec,
        audio_channels: parsed.audioChannels,
        hdr: parsed.hdr,
      };
      const extension = mediaFileExtension(mediaFile);

      let newName: string;
      try {
        switch (metadata.kind) {
          case "movie":
            newName = this.templateEngine.renderMovie(metadata, extension, extraContext);
            break;
          case "episode":
            newName = this.templateEngine.renderEpisode(metadata, extension, extraContext);
            break;
          case "track": {
            // Fill in track/disc numbers from the tags when the provider had none.
            const tags = mediaFile.parsedMusicInfo;
            let track = metadata;
            if (tags) {
              if (track.trackNumber == null && tags.trackNumber) {
                track = { ...track, trackNumber: tags.trackNumber };
              }
              if (track.discNumber == null && tags.discNumber) {
                track = { ...track, discNumber: tags.discNumber };
              }
              track = withTagDetails(track, tags);
              mediaFile.matchedMetadata = track;
            }
            newName = this.templateEngine.renderTrack(track, extension, extraContext);
            break;
          }
          default:
            operations.push(skipped(mediaFile, "unknown_metadata", UNKNOWN_METADATA_MESSAGE));
            continue;
        }
      } catch (error) {
        if (!(error instanceof TemplateError)) throw error;
        operations.push(skipped(mediaFile, "template_error", error.message));
        continue;
      }

      // A name the user typed replaces the template's file name (its folders stay).
      if (mediaFile.correction?.customName !== undefined) {
        newName = applyCustomName(newName, mediaFile.correction.customName, extension);
      }

      const destDir =
        (typeof destinationDir === "function" ? destinationDir(mediaFile) : destinationDir) ??
        path.dirname(mediaFile.path);
      const desired = path.join(destDir, newName);
      const newPath = await this.resolveDestination(mediaFile.path, desired, reserved, mediaFile, associatedFinder, signal);
      if (newPath === undefined) {
        operations.push(
          skipped(mediaFile, "duplicate_destination", DUPLICATE_DESTINATION_MESSAGE, desired),
        );
        continue;
      }

      const associatedFiles: AssociatedFileRename[] = [];
      const settings = this.associatedFilesSettings;
      if (settings.enabled && !nameOnly) {
        const extensions = getExtensionsFromSettings({
          includeSubtitles: settings.subtitles,
          includeNfo: settings.nfo,
          includeImages: settings.images,
        });
        if (extensions.size > 0) {
          const known =
            reread && !reread.has(folderKey(mediaFile.path)) ? this.lastFound.get(mediaFile) : undefined;
          const associated = known ?? (await associatedFinder.find(mediaFile.path, extensions));
          found.set(mediaFile, associated);
          const newBaseName = pathStem(newPath);
          const originalStem = pathStem(mediaFile.path);
          for (const assoc of associated) {
            const generated = generateAssociatedDestination(
              assoc.path,
              newBaseName,
              originalStem,
            );
            const assocDest = await this.resolveDestination(
              assoc.path,
              path.join(path.dirname(newPath), path.basename(generated)),
              reserved,
              mediaFile,
              associatedFinder,
              signal,
            );
            if (assocDest === undefined) continue;
            associatedFiles.push({
              source: assoc.path,
              destination: assocDest,
              fileType: assoc.fileType,
            });
          }
        }
      }

      operations.push(
        createRenameOperation({
          source: mediaFile.path,
          destination: newPath,
          mediaFile,
          associatedFiles,
        }),
      );
    }

    if (!nameOnly) this.lastFound = found;
    for (const op of operations) if (!reserved.contested.has(op.mediaFile)) uncontested.add(op);
    return operations;
  }

  /**
   * The destination each file would get on its own, for showing names while
   * others are still looked up (`onFileFound`); undefined for a file without
   * a match or a usable name. Not a plan: conflicts with other files or the
   * disk are not checked, so `generatePreview` can still decide otherwise.
   */
  async previewDestinations(
    mediaFiles: readonly PlannedMediaFile[],
    destinationDir?: string | DestinationDirResolver,
  ): Promise<(string | undefined)[]> {
    const planner = new RenameService({
      templateEngine: this.templateEngine,
      associatedFilesSettings: { ...this.associatedFilesSettings, enabled: false },
      conflictStrategy: "skip",
    });
    // Copies: planning fills in track numbers from the tags.
    const operations = await planner.generatePreview(mediaFiles.map((file) => ({ ...file })), destinationDir);
    return operations.map((op) =>
      op.status === "pending" || op.skipReason === "duplicate_destination" ? op.destination : undefined,
    );
  }

  /**
   * Execute rename operations (see `FileRenamer.execute`); operations are
   * updated in place. Operations the renamer skips get a `skipReason`.
   */
  async executeRename<T extends RenameOperation>(
    operations: T[],
    progressCallback?: ProgressCallback,
  ): Promise<T[]> {
    await this.fileRenamer.execute(operations, progressCallback);
    for (const op of operations as (T & { skipReason?: SkipReason })[]) {
      if (op.status === "skipped" && !op.skipReason && op.errorMessage) {
        const reason = RENAMER_SKIP_REASONS[op.errorMessage];
        if (reason) op.skipReason = reason;
      }
    }
    return operations;
  }

  /** Undo completed operations (see `FileRenamer.undo`). */
  async undoRename<T extends RenameOperation>(
    operations: T[],
    progressCallback?: ProgressCallback,
  ): Promise<T[]> {
    await this.fileRenamer.undo(operations, progressCallback);
    return operations;
  }

  /** A file whose lookup was canceled: like a failed one, it is looked up again next time. */
  canceledFile(filePath: string): PlannedMediaFile {
    const parsedInfo = this.parser.parse(path.basename(filePath));
    return {
      path: filePath,
      parsedInfo: isMusicFile(filePath) ? { ...parsedInfo, mediaType: "music" } : parsedInfo,
      lookupError: { kind: "other", name: "Canceled", message: "The lookup was canceled." },
    };
  }

  /** Parse, fetch metadata, and plan operations in one call. */
  async processFiles(
    paths: readonly string[],
    options: ProcessOptions = {},
  ): Promise<PlannedOperation[]> {
    const { progressCallback, signal, answered } = options;
    const phase =
      (p: ProcessPhase): ProgressCallback =>
      (current, total, message) =>
        progressCallback?.(current, total, message, p);

    signal?.throwIfAborted();
    const mediaFiles = await this.parseFiles(paths, phase("parse"), signal);
    await this.fetchMetadata(mediaFiles, {
      forceType: options.forceType,
      progressCallback: phase("fetch"),
      signal,
      deferTagChecks: options.deferTagChecks,
      onFileFound: options.onFileFound,
      answered,
    });
    signal?.throwIfAborted();
    return this.generatePreview(mediaFiles, options.destinationDir, { signal });
  }
}
