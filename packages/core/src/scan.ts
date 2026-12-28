/**
 * Finding media files on disk.
 *
 * One implementation of the scanning that the Python `RenameService`, CLI,
 * and GUI each did with `Path.glob` / `Path.rglob`.
 */

import { realpath } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Limiter } from "./concurrency";
import type { MediaType } from "./models";
import { MUSIC_EXTENSIONS } from "./musicParser";

/** Recognized video file extensions (lowercase, with leading dot). */
export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".mov",
  ".wmv",
  ".flv",
  ".webm",
  ".m4v",
  ".mpg",
  ".mpeg",
  ".ts",
  ".m2ts",
]);

/** All recognized media extensions (video and music). */
export const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  ...VIDEO_EXTENSIONS,
  ...MUSIC_EXTENSIONS,
]);

/** Check if a file is a video file based on its extension (case-insensitive). */
export function isVideoFile(filePath: string): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** Check if a file is a video or music file based on its extension (case-insensitive). */
export function isMediaFile(filePath: string): boolean {
  return MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * The extensions to scan for a media type: music extensions for "music",
 * video extensions for "movie" and "tv_episode", and both otherwise.
 */
export function extensionsForMediaType(mediaType?: MediaType): ReadonlySet<string> {
  if (mediaType === "music") return MUSIC_EXTENSIONS;
  if (mediaType === "movie" || mediaType === "tv_episode") return VIDEO_EXTENSIONS;
  return MEDIA_EXTENSIONS;
}

export interface ScanOptions {
  /** Scan subdirectories too. Default false. */
  recursive?: boolean;
  /** Only scan for this media type's extensions. Default: all media. */
  mediaType?: MediaType;
  /**
   * Extensions to match (lowercase, with leading dot). Overrides
   * `mediaType` when given.
   */
  extensions?: ReadonlySet<string>;
}

/**
 * Disk questions of one scan in flight at once. Node answers them on four
 * threads shared by the whole app. When a network share stops answering, two
 * stay free: one more question to that share (a watched folder on it) still
 * does not hold up all other file work.
 */
const CONCURRENT_READS = 2;

/** Asks the disk one question, when it is its turn. */
type DiskRead = <T>(ask: () => Promise<T>) => Promise<T>;

/** Run a scan; once it has ended (or failed), nothing more is asked for it. */
async function withDiskReads<T>(scan: (read: DiskRead) => Promise<T>): Promise<T> {
  const limiter = new Limiter(CONCURRENT_READS);
  let ended = false;
  try {
    return await scan((ask) =>
      limiter.run(async () => {
        if (ended) throw new Error("The scan has ended");
        return ask();
      }),
    );
  } finally {
    ended = true;
  }
}

/**
 * Wait for all, in order. When several fail, the first in the list decides
 * the error: the one a scan of one folder at a time would have met.
 */
async function inOrder<T>(started: readonly Promise<T>[]): Promise<T[]> {
  for (const one of started) one.catch(() => undefined);
  const results: T[] = [];
  for (const one of started) results.push(await one);
  return results;
}

interface FoundFile {
  file: string;
  /** The entry itself is a symbolic link. */
  link: boolean;
}

async function walk(
  dir: string,
  extensions: ReadonlySet<string>,
  recursive: boolean,
  out: FoundFile[],
  read: DiskRead,
): Promise<void> {
  const entries = await read(() => readdir(dir, { withFileTypes: true }));
  const pending: Promise<void>[] = [];
  for (const entry of entries) {
    // Hidden files and folders, including macOS "._name" AppleDouble files
    // that appear on non-HFS volumes, are never media.
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (recursive) pending.push(walk(full, extensions, recursive, out, read));
      continue;
    }
    if (!extensions.has(path.extname(entry.name).toLowerCase())) continue;

    if (entry.isFile()) {
      out.push({ file: full, link: false });
    } else if (entry.isSymbolicLink()) {
      // Follow links to files; do not descend into linked directories
      // (Path.rglob does not either).
      pending.push(
        read(() => stat(full)).then(
          (s) => {
            if (s.isFile()) out.push({ file: full, link: true });
          },
          () => undefined,
        ),
      );
    }
  }
  await inOrder(pending);
}

/**
 * Scan a directory for media files.
 *
 * Extensions match case-insensitively; hidden entries are skipped. The
 * result is sorted by full path.
 */
export async function scanDirectory(
  directory: string,
  options: ScanOptions = {},
): Promise<string[]> {
  const extensions = options.extensions ?? extensionsForMediaType(options.mediaType);
  const found: FoundFile[] = [];
  await withDiskReads((read) => walk(path.resolve(directory), extensions, options.recursive ?? false, found, read));
  return found.map((f) => f.file).sort();
}

export interface CollectOptions extends ScanOptions {
  /**
   * Also apply the extension filter to paths that name files directly.
   * Default false: a file the user named is always included (as the Python
   * CLI does). Set it for drag-and-drop, as the Python GUI does.
   */
  filterExplicitFiles?: boolean;
}

/** A collected file and the real path that identifies it. */
export interface CollectedFile {
  path: string;
  /** Undefined on lookup failure. Never cache a failed lookup as a link-free path. */
  realPath: string | undefined;
}

// The JavaScript `fs.realpath`, which gives what `realpathSync` gives.
// `fs.promises.realpath` asks the system, which can also change the case.
const resolveLinks = promisify(realpath);

/** Resolve a listed file again if its link may have changed since the scan. */
export async function resolveMediaPath(file: string): Promise<string | undefined> {
  try {
    return await resolveLinks(file);
  } catch {
    return undefined;
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Collect media files from a mix of file and directory paths: files are
 * taken as they are, directories are scanned. Paths that do not exist are
 * ignored. Duplicates (by real path) are removed and the result is sorted
 * by full path. All returned paths are absolute.
 */
export async function collectMediaFiles(
  paths: readonly string[],
  options: CollectOptions = {},
): Promise<string[]> {
  return (await collectMediaFilesWithRealPaths(paths, options)).map((f) => f.path);
}

/** `collectMediaFiles`, with the real path of every file. */
export function collectMediaFilesWithRealPaths(
  paths: readonly string[],
  options: CollectOptions = {},
): Promise<CollectedFile[]> {
  const extensions = options.extensions ?? extensionsForMediaType(options.mediaType);

  return withDiskReads(async (read) => {
    const real = (p: string) => read(() => resolveMediaPath(p));

    const collect = async (input: string): Promise<CollectedFile[]> => {
      const resolved = path.resolve(input);
      const info = await read(() => stat(resolved)).catch(() => undefined);
      if (info?.isDirectory()) {
        const found: FoundFile[] = [];
        await walk(resolved, extensions, options.recursive ?? false, found, read);
        found.sort((a, b) => compare(a.file, b.file));
        // In a folder that is its own real path, so is every file that is not
        // a link: linked folders are not entered. Asking about each file
        // costs a round trip per file on a network share.
        const linkFree = (await real(resolved)) === resolved;
        return inOrder(
          found.map(async ({ file, link }) => ({ path: file, realPath: linkFree && !link ? file : await real(file) })),
        );
      }
      if (!info?.isFile()) return [];
      if (options.filterExplicitFiles && !extensions.has(path.extname(resolved).toLowerCase())) return [];
      return [{ path: resolved, realPath: await real(resolved) }];
    };

    const seen = new Set<string>();
    const files: CollectedFile[] = [];
    for (const file of (await inOrder(paths.map(collect))).flat()) {
      const key = file.realPath ?? file.path;
      if (seen.has(key)) continue;
      seen.add(key);
      files.push(file);
    }
    return files.sort((a, b) => compare(a.path, b.path));
  });
}
