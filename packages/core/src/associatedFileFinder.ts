/**
 * `findAssociatedFiles` for many media files at once.
 *
 * `findAssociatedFiles` lists the media file's folder and checks every name
 * in it, so planning n files in one folder costs n listings of n names. A
 * finder lists each folder once and finds the dotted variants (movie.en.srt)
 * with a prefix search over the sorted names. The listing also tells which
 * same-named companions cannot exist, so the disk is asked only about names
 * that might: asking for every extension is a round trip each on a network
 * share. Results are the same as `findAssociatedFiles`, in the same order
 * (see the test). The listing is taken once per finder, so use one finder
 * per plan.
 */

import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { getFileType, pathStem, pathSuffix, type AssociatedFile } from "./associatedFiles";
import { askForPlan, seemsToBeFile } from "./planChecks";

/**
 * A key that is equal for any two names a filesystem may treat as the same
 * file: whatever its case and Unicode normalization rules, they leave the
 * same ASCII behind. Unrelated names may share a key, so equal keys only mean
 * "ask the disk".
 */
export function coarseNameKey(name: string): string {
  // Lowercase first: only "ß" expands to "SS", capital "ẞ" does not.
  return name.normalize("NFKD").toLowerCase().toUpperCase().toLowerCase().replace(/[^\x00-\x7f]+/g, "");
}

/** Windows and FAT also open a file by a short name (MOVIE~1.SRT) that no listing shows. */
const SHORT_NAME = /~\d/;

/**
 * Names that can open a file although the listing shows another name or
 * none: short names (Samba makes them without a digit too), hidden folders
 * such as `.zfs`, and on Windows trailing dots and spaces, streams
 * (`name:stream`), and devices (`NUL.mkv`).
 */
const UNLISTED_NAME = /~|^\.|[. ]$|:|^(con|prn|aux|nul|com.|lpt.|conin\$|conout\$) *(\.|$)/i;

/** Questions about a source folder that are cheaper than listing it. */
const LIST_AFTER = 8;

interface FolderIndex {
  /** Names in listing order. */
  names: string[];
  /** Indexes into `names`, sorted by the names' stems. */
  byStem: number[];
  stems: string[];
  /** `coarseNameKey` of every name; undefined when the folder cannot be listed and entered. */
  keys: ReadonlySet<string> | undefined;
}

/**
 * Rejects when the names in `dir` cannot be reached. Its mode usually tells,
 * and is known once the folder is listed; an access check asks an SMB server
 * again for every folder.
 */
async function mustBeEnterable(dir: string): Promise<void> {
  const { mode, uid } = await stat(dir);
  const mine = uid === process.getuid?.();
  if (mine ? mode & 0o100 : (mode & 0o111) === 0o111) return;
  await access(dir, constants.X_OK);
}

async function indexFolder(dir: string, signal: AbortSignal | undefined): Promise<FolderIndex> {
  let names: string[] = [];
  let keys: Set<string> | undefined;
  try {
    names = await askForPlan(() => readdir(dir), signal);
    // A folder that can be listed but not entered fails every question; let it.
    await askForPlan(() => mustBeEnterable(dir), signal);
    keys = new Set(names.map(coarseNameKey));
  } catch {
    signal?.throwIfAborted();
    // Missing or unreadable: ask the disk about every companion.
  }
  const stems = names.map((name) => pathStem(name));
  const byStem = names.map((_, i) => i).sort((a, b) => (stems[a]! < stems[b]! ? -1 : stems[a]! > stems[b]! ? 1 : a - b));
  return { names, byStem, stems, keys };
}

export class AssociatedFileFinder {
  private readonly folders = new Map<string, Promise<FolderIndex>>();
  /** Questions about folders that are not listed, counted by `surelyFree`. */
  private readonly unlisted = new Map<string, number>();

  /** `signal` stops the finder: what it is asked then rejects with the signal's reason. */
  constructor(private readonly signal?: AbortSignal) {}

  private folder(dir: string): Promise<FolderIndex> {
    let index = this.folders.get(dir);
    if (!index) {
      index = indexFolder(dir, this.signal);
      this.folders.set(dir, index);
    }
    return index;
  }

  /**
   * True when the listing of its folder shows that surely nothing is at `p`,
   * a new name for `source`. False only means "ask the disk". An output
   * folder is not listed to find out: it can be huge, for a few files. The
   * folder `source` is in is, after some questions about it.
   */
  async surelyFree(p: string, source: string): Promise<boolean> {
    const dir = path.dirname(p);
    let folder = this.folders.get(dir);
    if (!folder && dir === path.dirname(path.normalize(source))) {
      const questions = (this.unlisted.get(dir) ?? 0) + 1;
      this.unlisted.set(dir, questions);
      if (questions > LIST_AFTER) folder = this.folder(dir);
    }
    const keys = (await folder)?.keys;
    const name = path.basename(p);
    return keys !== undefined && !UNLISTED_NAME.test(name) && !keys.has(coarseNameKey(name));
  }

  /** Same as `findAssociatedFiles(mediaPath, extensions)`. */
  async find(mediaPath: string, extensions: ReadonlySet<string>): Promise<AssociatedFile[]> {
    const media = path.normalize(mediaPath);
    const baseName = pathStem(media);
    const parentDir = path.dirname(media);
    const associated: AssociatedFile[] = [];
    const { names, byStem, stems, keys } = await this.folder(parentDir);

    // Files with the same base name (existence follows the filesystem's case rules).
    const baseKey = coarseNameKey(baseName);
    const listed = SHORT_NAME.test(baseName) ? undefined : keys;
    for (const ext of extensions) {
      if (listed && !listed.has(baseKey + ext)) continue;
      const potential = path.join(parentDir, `${baseName}${ext}`);
      if (potential !== media && (await seemsToBeFile(potential, this.signal))) {
        associated.push({ path: potential, fileType: getFileType(potential) });
      }
    }

    // Dotted variants: names whose stem starts with "<baseName>.", in listing order.
    const prefix = `${baseName}.`;
    let lo = 0;
    let hi = byStem.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (stems[byStem[mid]!]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    const matches: number[] = [];
    for (let k = lo; k < byStem.length && stems[byStem[k]!]!.startsWith(prefix); k++) matches.push(byStem[k]!);
    matches.sort((a, b) => a - b);

    for (const i of matches) {
      const file = path.join(parentDir, names[i]!);
      if (file === media || associated.some((a) => a.path === file)) continue;
      if (extensions.has(pathSuffix(file).toLowerCase()) && (await seemsToBeFile(file, this.signal))) {
        associated.push({ path: file, fileType: getFileType(file) });
      }
    }
    return associated;
  }
}
