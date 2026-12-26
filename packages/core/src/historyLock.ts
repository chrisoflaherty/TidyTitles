import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigError } from "./errors";

/** How long history writers wait for another process's lock. */
export const HISTORY_LOCK_TIMEOUT_MS = 10_000;
/** Age after which to check for a crashed owner. */
export const HISTORY_LOCK_STALE_MS = 30_000;

async function release(dir: string, owner: string): Promise<void> {
  // Only remove our own marker. A successor's nonempty directory cannot be removed by rmdir.
  await unlink(path.join(dir, owner)).catch(() => undefined);
  await rmdir(dir).catch(() => undefined);
}

async function reapStaleLock(lock: string): Promise<void> {
  const info = await lstat(lock);
  if (Date.now() - info.mtimeMs <= HISTORY_LOCK_STALE_MS) return;
  if (info.isFile() && info.size === 0) {
    // Older versions created an empty file. unlink cannot remove a new directory lock.
    await unlink(lock);
    return;
  }
  if (!info.isDirectory()) return;
  const owners = await readdir(lock);
  if (owners.length === 0) return rmdir(lock);
  if (owners.length !== 1) return;
  const owner = owners[0]!;
  const match = /^(\d+)\.[\da-f-]{36}$/.exec(owner);
  if (!match) return;
  // Another writer may have acquired the lock between lstat and readdir.
  const marker = await lstat(path.join(lock, owner));
  if (Date.now() - marker.mtimeMs <= HISTORY_LOCK_STALE_MS) return;
  try {
    process.kill(Number(match[1]), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") await release(lock, owner);
  }
}

/**
 * Publish a nonempty directory atomically. Even if several writers see a stale
 * lock at once, cleanup by marker name cannot unlink a different writer's lock.
 */
export async function withHistoryLock<T>(historyFile: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${historyFile}.lock`;
  const owner = `${process.pid}.${randomUUID()}`;
  const pending = `${lock}.${owner}`;
  await mkdir(path.dirname(historyFile), { recursive: true });
  await mkdir(pending);
  let acquired = false;
  try {
    await writeFile(path.join(pending, owner), "");
    const deadline = performance.now() + HISTORY_LOCK_TIMEOUT_MS;
    while (performance.now() < deadline) {
      try {
        // Windows can rename a directory over a legacy lock file. Honor
        // that file until its owner releases it or stale cleanup succeeds.
        const occupied = await lstat(lock).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (!occupied) {
          await rename(pending, lock);
          acquired = true;
          break;
        }
      } catch (error) {
        // Existing directories and legacy files produce different errors across platforms.
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes(code)) throw error;
      }
      await reapStaleLock(lock).catch(() => undefined);
      await delay(20);
    }
    if (!acquired) {
      throw new ConfigError(`The rename history is in use by another TidyTitles process (lock file ${lock})`);
    }
    return await fn();
  } finally {
    await release(acquired ? lock : pending, owner);
  }
}
