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
import { constants } from "node:fs";
import { access, copyFile, lstat, stat, statfs, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Smallest file worth starting `cp` for. Starting it takes 2 to 3 ms
 * whatever the size, about as long as copying 4 MB on an internal SSD.
 */
export const CLONE_MIN_BYTES = 4 * 1024 * 1024;

/**
 * Clone `source` to `temp` with `cp -c` (macOS). False when there is no
 * clone, for whatever reason; then nothing of it is left at `temp`.
 */
async function cloneWithCp(source: string, temp: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  let size: bigint;
  try {
    const from = await stat(source, { bigint: true });
    // No blocks: nothing to gain, or a cloud file whose data is not on this Mac.
    if (!from.isFile() || from.size < CLONE_MIN_BYTES || from.blocks === 0n) return false;
    const folder = path.dirname(temp);
    // `cp -c` silently makes a full copy where it cannot clone, so only ask
    // within one APFS volume (the type of the startup volume; the numbers
    // themselves are not fixed).
    const [into, volume, startup] = await Promise.all([stat(folder, { bigint: true }), statfs(folder), statfs("/")]);
    if (into.dev !== from.dev || volume.type !== startup.type) return false;
    // A clone gets the folder's group; a plain copy keeps the file's.
    if (into.gid !== from.gid) return false;
    // A clone keeps the "locked" flag, and a locked temporary file could be
    // neither put in place nor removed. Locked files are not writable.
    await access(source, constants.W_OK);
    if (await lstat(temp).catch(() => undefined)) return false;
    size = from.size;
  } catch {
    return false;
  }
  try {
    // -n: never replace a file. `--`: names may start with "-".
    await run("/bin/cp", ["-c", "-n", "--", source, temp]);
    const made = await lstat(temp, { bigint: true });
    if (made.isFile() && made.size === size) return true;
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
export async function copyToTemporary(source: string, temp: string): Promise<void> {
  if (await cloneWithCp(source, temp)) return;
  await copyFile(source, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}
