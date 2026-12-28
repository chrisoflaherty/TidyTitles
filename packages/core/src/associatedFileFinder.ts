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

import { constants, statSync } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { getFileType, pathStem, pathSuffix, type AssociatedFile } from "./associatedFiles";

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

async function indexFolder(dir: string): Promise<FolderIndex> {
  let names: string[] = [];
  let keys: Set<string> | undefined;
  try {
    names = await readdir(dir);
    // A folder that can be listed but not entered fails every question; let it.
    await mustBeEnterable(dir);
    keys = new Set(names.map(coarseNameKey));
  } catch {
    // Missing or unreadable: ask the disk about every companion.
  }
  const stems = names.map((name) => pathStem(name));
  const byStem = names.map((_, i) => i).sort((a, b) => (stems[a]! < stems[b]! ? -1 : stems[a]! > stems[b]! ? 1 : a - b));
  return { names, byStem, stems, keys };
}

export class AssociatedFileFinder {
  private readonly folders = new Map<string, Promise<FolderIndex>>();

  private folder(dir: string): Promise<FolderIndex> {
    let index = this.folders.get(dir);
    if (!index) {
      index = indexFolder(dir);
      this.folders.set(dir, index);
    }
    return index;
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
      if (potential !== media && statSync(potential, { throwIfNoEntry: false })?.isFile()) {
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
      if (extensions.has(pathSuffix(file).toLowerCase()) && statSync(file, { throwIfNoEntry: false })?.isFile()) {
        associated.push({ path: file, fileType: getFileType(file) });
      }
    }
    return associated;
  }
}
