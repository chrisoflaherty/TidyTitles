/**
 * Copying a file to a new temporary name, without copying the data where
 * the filesystem can share it (a clone, or reflink).
 *
 * On Linux, Node passes COPYFILE_FICLONE on to the filesystem. On macOS it
 * ignores the flag and always copies every byte, so there a clone is made
 * with the system's `cp -c`. Whatever goes wrong with that, the plain copy
 * runs instead, so a clone is only ever a faster way to the same file.
 */

import { execFile } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { access, copyFile, lstat, stat, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Smallest file worth cloning for a copy. The three short programs take 2 to
 * 3 ms whatever the size, about as long as copying 5 MB on an internal SSD.
 */
export const CLONE_MIN_BYTES = 8 * 1024 * 1024;

/** The same for a rewrite, which waits until its data is on the disk: a clone has little to write. */
export const CLONE_MIN_BYTES_SYNCED = 4 * 1024 * 1024;

/** A clone takes milliseconds; one that hangs is given up for a plain copy. */
const CLONE_TIMEOUT_MS = 30_000;

/** Run a system program by its full path, without the user's environment (it can change what `cp` does). */
const runTool = (file: string, args: string[]) => run(file, args, { env: {}, timeout: CLONE_TIMEOUT_MS });

/** What must hold before a clone is tried, or undefined when only a plain copy will do. */
async function cloneableSource(source: string, temp: string, minBytes: number): Promise<BigIntStats | undefined> {
  const from = await stat(source, { bigint: true });
  if (!from.isFile() || from.size < minBytes) return undefined;
  // Fewer blocks than bytes: sparse, compressed, or a cloud file whose data is not on this Mac.
  if (from.blocks * 512n < from.size) return undefined;
  const folder = path.dirname(temp);
  // `cp -c` silently makes a full copy where it cannot clone, so only ask
  // within one APFS volume (the type of the startup volume; the numbers
  // themselves are not fixed).
  const [into, volume, startup] = await Promise.all([stat(folder, { bigint: true }), statfs(folder), statfs("/")]);
  if (into.dev !== from.dev || volume.type !== startup.type) return undefined;
  // A clone gets the folder's group; a plain copy keeps the file's.
  if (into.gid !== from.gid) return undefined;
  // A clone keeps the "locked" flag, and a locked temporary file could be
  // neither put in place nor removed. Locked files are not writable.
  await access(source, constants.W_OK);
  if (await lstat(temp).catch(() => undefined)) return undefined;
  return from;
}

/** Whether `temp` is a file of its own with the size of `from`, and `source` is still as it was. */
async function isCompleteClone(from: BigIntStats, source: string, temp: string): Promise<boolean> {
  const [made, now] = await Promise.all([lstat(temp, { bigint: true }), stat(source, { bigint: true })]);
  return (
    made.isFile() &&
    made.size === from.size &&
    made.nlink === 1n &&
    made.dev === from.dev &&
    made.ino !== from.ino &&
    now.ino === from.ino &&
    now.size === from.size &&
    now.mtimeNs === from.mtimeNs
  );
}

/**
 * Clone `source` to `temp` with `cp -c` (macOS). False when there is no
 * clone, for whatever reason; then nothing of it is left at `temp`.
 *
 * The result has what a plain copy has: a clone also brings the extended
 * attributes (Finder tags, quarantine, resource fork) and the hidden flag,
 * which are taken off again, so that a file comes out the same whatever its
 * size and wherever it goes. ACLs are not cloned.
 */
async function cloneWithCp(source: string, temp: string, minBytes: number): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const from = await cloneableSource(source, temp, minBytes).catch(() => undefined);
  if (!from) return false;
  // Never relative: a name could start with "-", and `xattr` has no "--".
  const target = path.resolve(temp);
  try {
    // -n: never replace a file.
    await runTool("/bin/cp", ["-c", "-n", path.resolve(source), target]);
    await Promise.all([runTool("/usr/bin/xattr", ["-c", target]), runTool("/usr/bin/chflags", ["nohidden", target])]);
    if (await isCompleteClone(from, source, temp)) return true;
  } catch {
    // Copied the plain way instead.
  }
  await unlink(temp).catch(() => undefined);
  return false;
}

/**
 * Copy `source` (followed when it is a symlink) to `temp`, which must not
 * exist. The modification time of the result is not defined. On failure a
 * partial file may be left at `temp`; the caller removes it.
 */
export async function copyToTemporary(source: string, temp: string, minBytes = CLONE_MIN_BYTES): Promise<void> {
  if (await cloneWithCp(source, temp, minBytes)) return;
  await copyFile(source, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}
