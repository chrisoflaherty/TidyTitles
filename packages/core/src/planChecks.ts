/**
 * Disk questions for planning. They never block: a blocking call to a slow
 * network share freezes the desktop app until the share answers.
 *
 * For planning only. The answer can be out of date by the time it arrives,
 * so never replace, move, or delete a file because of one; `FileRenamer`
 * makes its own checks right before it touches a file. Internal to core.
 */

import { access, stat } from "node:fs";
import { stat as statFile } from "node:fs/promises";
import path from "node:path";
import { abortable, Limiter } from "./concurrency";

/**
 * Node has four threads for file calls, and a share that stopped answering
 * holds one per call, even after a cancel. Two stay free for everything else.
 */
const calls = new Limiter(2);

// Callbacks where a question is asked per file: a rejected promise from
// node:fs/promises costs noticeably more than the answer on a local disk.

/** Run one disk question for planning; rejects as soon as `signal` aborts, whatever the disk does. */
export function askForPlan<T>(question: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return abortable(calls.run(question, signal), signal);
}

/** `existsSync` for planning. */
export function nameSeemsTaken(p: string, signal?: AbortSignal): Promise<boolean> {
  return askForPlan(
    () =>
      new Promise<boolean>((resolve) => {
        // Never throws: a name no file can have (one with a null byte) is free, as in existsSync.
        if (p.includes("\0")) return resolve(false);
        access(p, (error) => {
          // As in existsSync: access() alone accepts a broken link on Windows.
          if (!error && process.platform === "win32") stat(p, (broken) => resolve(!broken));
          else resolve(!error);
        });
      }),
    signal,
  );
}

/** `statSync(p, { throwIfNoEntry: false })?.isFile()` for planning; other errors are thrown, as there. */
export function seemsToBeFile(p: string, signal?: AbortSignal): Promise<boolean> {
  return askForPlan(
    () =>
      new Promise<boolean>((resolve, reject) => {
        stat(p, (error, info) => {
          if (!error) resolve(info.isFile());
          else if (error.code === "ENOENT" || error.code === "ENOTDIR") resolve(false);
          else reject(error);
        });
      }),
    signal,
  );
}

/** True when two paths differ, but only in letter case or Unicode normalization. */
export function differsOnlyInCase(source: string, destination: string): boolean {
  if (source === destination) return false;
  const fold = (p: string) => path.normalize(p).normalize("NFC").toLowerCase();
  return fold(source) === fold(destination);
}

/** `isCaseOnlyRename` for planning. */
export async function seemsCaseOnlyRename(source: string, destination: string, signal?: AbortSignal): Promise<boolean> {
  if (!differsOnlyInCase(source, destination)) return false;
  return askForPlan(async () => {
    try {
      const a = await statFile(source, { bigint: true });
      const b = await statFile(destination, { bigint: true });
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  }, signal);
}
