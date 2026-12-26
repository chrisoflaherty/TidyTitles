import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { ConfigError } from "./errors";

/** How long history writers wait for another process's lock. */
export const HISTORY_LOCK_TIMEOUT_MS = 10_000;
/** Age after which to check for a crashed owner. */
export const HISTORY_LOCK_STALE_MS = 30_000;

/** Name of the marker in a lock: process id and a random id. Its text is the owner's process scope. */
const OWNER = /^(\d+)\.[\da-f-]{36}$/;

async function release(dir: string, owner: string): Promise<void> {
  // Only remove our own marker. A successor's nonempty directory cannot be removed by rmdir.
  await unlink(path.join(dir, owner)).catch(() => undefined);
  await rmdir(dir).catch(() => undefined);
}

/**
 * What makes a process id meaningful: this boot of this computer and, on
 * Linux, the process id namespace (containers share a boot id but not ids).
 * A host name is not enough, two computers can have the same one. Empty
 * where nothing certain is cheap to read (Windows).
 */
async function readProcessScope(): Promise<string> {
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 1_000 });
    return stdout.trim();
  }
  if (process.platform === "linux") {
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    return boot && `${boot} ${await readlink("/proc/self/ns/pid")}`;
  }
  return "";
}

let cachedScope: Promise<string> | undefined;
function processScope(): Promise<string> {
  return (cachedScope ??= readProcessScope().catch(() => ""));
}

/** Only "no such process" counts: a process we may not signal (EPERM) is alive. */
function isGone(pid: string): boolean {
  try {
    process.kill(Number(pid), 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

/**
 * Release a crashed process's lock without waiting for it to become stale.
 * Its marker must name this very process scope. A reused process id reads as
 * alive. Anything else is left to `reapStaleLock`.
 */
async function releaseCrashedLock(lock: string, scope: string): Promise<void> {
  if (!scope) return;
  const owners = await readdir(lock);
  const pid = owners.length === 1 ? OWNER.exec(owners[0]!)?.[1] : undefined;
  if (pid === undefined || (await readFile(path.join(lock, owners[0]!), "utf8")) !== scope) return;
  if (isGone(pid)) await release(lock, owners[0]!);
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
  const match = OWNER.exec(owner);
  if (!match) return;
  // Another writer may have acquired the lock between lstat and readdir.
  const marker = await lstat(path.join(lock, owner));
  if (Date.now() - marker.mtimeMs <= HISTORY_LOCK_STALE_MS) return;
  if (isGone(match[1]!)) await release(lock, owner);
}

/**
 * Publish a nonempty directory atomically. Even if several writers see a stale
 * lock at once, cleanup by marker name cannot unlink a different writer's lock.
 */
export async function withHistoryLock<T>(historyFile: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${historyFile}.lock`;
  const owner = `${process.pid}.${randomUUID()}`;
  const pending = `${lock}.${owner}`;
  const scope = await processScope();
  await mkdir(path.dirname(historyFile), { recursive: true });
  await mkdir(pending);
  let acquired = false;
  try {
    await writeFile(path.join(pending, owner), scope);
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
      await releaseCrashedLock(lock, scope).catch(() => undefined);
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
