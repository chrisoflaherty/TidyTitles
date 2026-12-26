/**
 * How a file gets to its new name: moved (the default), copied, or hard
 * linked, and how each of those is undone.
 *
 * Safety rules, shared by every mode:
 * - Stage copies under a hidden name. Publish with a hard link when
 *   possible. On volumes without links, claim the name with an exclusively
 *   created empty file and rename over that (`claimAndRename`).
 * - Never use a check followed by a replacing rename for an unoccupied
 *   destination. Another process can claim the name in between.
 * - Every file the app moves or creates is recorded with a fingerprint
 *   (device, inode, size, modification time), so undo can tell whether the
 *   file at the destination is still the one the app put there.
 */

import { randomUUID } from "node:crypto";
import { createReadStream, lstatSync, renameSync, statSync, unlinkSync, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  open,
  readlink,
  realpath,
  symlink,
  rename as fsRename,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { copyToTemporary } from "./cloneCopy";
import { RenameError } from "./errors";

/**
 * How files reach their destination:
 * - "move": rename (or, across volumes, copy and then delete the original)
 * - "copy": a new copy; the original stays where it is
 * - "hardlink": a second name for the same data; only within one volume
 */
export type TransferMode = "move" | "copy" | "hardlink";

export const TRANSFER_MODES: readonly TransferMode[] = ["move", "copy", "hardlink"];

export function isTransferMode(value: unknown): value is TransferMode {
  return TRANSFER_MODES.includes(value as TransferMode);
}

/**
 * Identity of a file the app moved or created, taken right after the
 * transfer. Device and inode are decimal strings (they can exceed 2^53);
 * `mtimeNs` is the modification time in nanoseconds, also a string.
 */
export interface FileFingerprint {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
}

/** What `FileRenamer` records on an operation (and its associated files) after a transfer. */
export interface TransferRecord {
  /** A copy may only be deleted if its original is still intact. */
  sourceFingerprint?: FileFingerprint;
  mode: TransferMode;
  /** Absent when the file could not be examined afterward (it is then never removed by undo). */
  fingerprint?: FileFingerprint;
}

function fingerprint(s: BigIntStats): FileFingerprint {
  return { dev: String(s.dev), ino: String(s.ino), size: String(s.size), mtimeNs: String(s.mtimeNs) };
}

/** The fingerprint of the file (not following links) at `p`, or undefined when nothing is there. */
export function fingerprintOf(p: string): FileFingerprint | undefined {
  try {
    return fingerprint(lstatSync(p, { bigint: true }));
  } catch {
    return undefined;
  }
}

/**
 * Some filesystems (FAT and exFAT on some systems, some network shares)
 * report inode 0 for every file; then the inode tells nothing.
 */
function inodeKnown(f: FileFingerprint): boolean {
  return f.ino !== "0";
}

/**
 * Whether two fingerprints are the same file: device and inode (or, where
 * inodes are unknown, size and modification time).
 *
 * A known limit: Linux reuses the inode number of a deleted file for the
 * next file created, so a file deleted and then recreated under the same
 * name can pass as the original. Undo then moves the new file back; nothing
 * is lost, but it is not the file that was renamed. Creation time would not
 * settle it: macOS rewrites it when a modification time is set earlier.
 */
export function sameFileIdentity(a: FileFingerprint, b: FileFingerprint): boolean {
  if (!inodeKnown(a) || !inodeKnown(b)) return a.dev === b.dev && a.size === b.size && a.mtimeNs === b.mtimeNs;
  return a.dev === b.dev && a.ino === b.ino;
}

/** Same file with the same size and modification time: unchanged since the fingerprint was taken. */
export function unchangedSince(current: FileFingerprint, recorded: FileFingerprint): boolean {
  return (
    sameFileIdentity(current, recorded) && current.size === recorded.size && current.mtimeNs === recorded.mtimeNs
  );
}

/**
 * Why a transfer could not be done, for front ends to branch on:
 * - "cross_device_link": a hard link was asked for across volumes
 * - "link_unsupported": the destination volume does not support hard links
 */
export type TransferFailureReason = "cross_device_link" | "link_unsupported";

/** A transfer that cannot be done for a reason the user should see per file. */
export class TransferError extends RenameError {
  readonly reason: TransferFailureReason;

  constructor(reason: TransferFailureReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

/** Skip message for a hard link that would cross volumes (see `SkipReason` "cross_device_link"). */
export const CROSS_DEVICE_LINK_MESSAGE = "A hard link can't cross volumes; the destination is on another volume";
/** Skip message for a volume without hard links (see `SkipReason` "link_unsupported"). */
export const LINK_UNSUPPORTED_MESSAGE = "The destination volume doesn't support hard links";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
}

/**
 * Error codes meaning "this filesystem cannot make hard links". EISDIR is what
 * libuv makes of ERROR_INVALID_FUNCTION, Windows' answer on FAT and exFAT.
 */
const NO_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EINVAL", "EISDIR"]);

/** A hidden temporary name next to `destination`. */
export function temporaryNameFor(destination: string): string {
  return path.join(path.dirname(destination), `.${randomUUID()}.tidytitles-tmp`);
}

/** The device of the nearest existing folder at or above `dir`, or undefined. */
function deviceOfNearestFolder(dir: string): bigint | undefined {
  let current = path.resolve(dir);
  for (;;) {
    try {
      return statSync(current, { bigint: true }).dev;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * True when `source` and the folder `destination` would be created in are
 * known to be on different volumes (false when either cannot be examined).
 */
export function crossesVolumes(source: string, destination: string): boolean {
  let sourceDev: bigint;
  try {
    sourceDev = statSync(source, { bigint: true }).dev;
  } catch {
    return false;
  }
  const destDev = deviceOfNearestFolder(path.dirname(destination));
  return destDev !== undefined && destDev !== sourceDev;
}

/**
 * `crossesVolumes` without blocking: the same questions in the same order.
 * On a network share, each answer can take a request.
 */
export async function crossesVolumesAsync(source: string, destination: string): Promise<boolean> {
  const deviceOf = (p: string) => stat(p, { bigint: true }).then((info) => info.dev, () => undefined);
  const sourceDev = await deviceOf(source);
  if (sourceDev === undefined) return false;
  for (let current = path.resolve(path.dirname(destination)); ; current = path.dirname(current)) {
    const destDev = await deviceOf(current);
    if (destDev !== undefined) return destDev !== sourceDev;
    if (path.dirname(current) === current) return false;
  }
}

async function preserveTimes(source: string, destination: string): Promise<void> {
  try {
    const st = await stat(source);
    await utimes(destination, st.atime, st.mtime);
  } catch {
    // Not every destination volume supports the source timestamps.
  }
}

/** Publish without replacing a concurrent arrival, including on volumes without links. */
export async function publishExclusive(temp: string, destination: string, staged: FileFingerprint): Promise<FileFingerprint> {
  try {
    await link(temp, destination);
    return staged;
  } catch (error) {
    if (!NO_LINK_CODES.has(errnoCode(error) ?? "")) throw error;
  }

  if (!(await claimAndRename(temp, destination, staged))) return copyExclusive(temp, destination, staged);
  // FAT and exFAT number an empty file anew when it is renamed. Anything else
  // that differs is not our file: the staged identity then matches nothing.
  const landed = fingerprintOf(destination);
  return landed && landed.size === staged.size && landed.mtimeNs === staged.mtimeNs ? landed : staged;
}

/** Error codes meaning "this volume cannot do that rename", not "this file is in trouble". */
const NO_RENAME_CODES = new Set(["EXDEV", "EEXIST", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Rename without replacing an arrival, on a volume without hard links: the
 * exclusive create fails if the name is taken, and once it succeeds, only our
 * own empty file is there to be replaced. Returns false, with the claim
 * removed, when the volume cannot rename the file (then it has to be copied).
 *
 * What remains: a program that replaces or opens our empty file, rather than
 * creating its own, between the last check and the rename loses that file.
 * The checks and the rename are synchronous so nothing else in this process,
 * such as a busy thread pool, can widen that gap. If the process dies in
 * between, the original is untouched and an empty file is left at the new name.
 */
async function claimAndRename(source: string, destination: string, expected: FileFingerprint): Promise<boolean> {
  const file = await open(destination, "wx");
  let claim: FileFingerprint;
  try {
    claim = fingerprint(await file.stat({ bigint: true }));
  } finally {
    await file.close();
  }
  // Not the modification time: WebDAV rounds it once the file is closed.
  const claimIsOurs = () => {
    const current = fingerprintOf(destination);
    return current !== undefined && current.size === "0" && sameFileIdentity(current, claim);
  };
  try {
    const info = lstatSync(source, { bigint: true });
    if (!info.isFile() || !unchangedSince(fingerprint(info), expected) || !claimIsOurs()) {
      throw new RenameError(`File changed while moving: ${source}`);
    }
    renameSync(source, destination);
    return true;
  } catch (error) {
    try {
      if (claimIsOurs()) unlinkSync(destination);
    } catch {
      // The volume is gone or read-only: an empty file may stay behind.
    }
    if (NO_RENAME_CODES.has(errnoCode(error) ?? "")) return false;
    throw error;
  }
}

async function copyExclusive(source: string, destination: string, expected: FileFingerprint): Promise<FileFingerprint> {
  // No atomic no-replace rename in Node. On FAT the destination is visible
  // during the copy. Keep the handle so a replacement cannot inherit our timestamps or identity.
  const info = await lstat(source, { bigint: true });
  if (!info.isFile() || !unchangedSince(fingerprint(info), expected)) {
    throw new RenameError(`Cannot verify regular file for copy: ${source}`);
  }
  const file = await open(destination, "wx", Number(info.mode));
  try {
    await file.writeFile(createReadStream(source));
    await file.utimes(info.atime, info.mtime).catch(() => undefined);
    return fingerprint(await file.stat({ bigint: true }));
  } catch (error) {
    const partial = await file.stat({ bigint: true }).catch(() => undefined);
    const current = fingerprintOf(destination);
    if (partial && current && unchangedSince(current, fingerprint(partial))) {
      await unlink(destination).catch(() => undefined);
    }
    throw error;
  } finally {
    await file.close();
  }
}

/** Publish a staged file. Return its identity for rollback if removing the source fails. */
async function commitTemporary(temp: string, destination: string, overwrite: boolean): Promise<FileFingerprint> {
  const staged = fingerprintOf(temp);
  try {
    if (!staged) throw new RenameError(`Cannot verify temporary file: ${temp}`);
    if (!overwrite) return await publishExclusive(temp, destination, staged);
    await fsRename(temp, destination);
    return staged;
  } catch (error) {
    if (errnoCode(error) === "EEXIST") throw new RenameError(`Destination already exists: ${destination}`);
    if (error instanceof RenameError) throw error;
    throw new RenameError(`Failed to put the file in place: ${errorText(error)}`, { cause: error });
  } finally {
    const left = fingerprintOf(temp);
    if (left && staged && sameFileIdentity(left, staged)) await unlink(temp).catch(() => undefined);
  }
}

async function stagedCopy(source: string, destination: string, overwrite: boolean): Promise<FileFingerprint> {
  const temp = temporaryNameFor(destination);
  try {
    await copyToTemporary(source, temp);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") await unlink(temp).catch(() => undefined);
    throw new RenameError(`Failed to copy file: ${errorText(error)}`, { cause: error });
  }
  await preserveTimes(source, temp);
  return commitTemporary(temp, destination, overwrite);
}

/** Copy into an existing folder without replacing a concurrent arrival when overwrite is off. */
export async function safeCopy(source: string, destination: string, overwrite: boolean): Promise<void> {
  await stagedCopy(source, destination, overwrite);
}

/**
 * Make `destination` a hard link to `source`. Fails with TransferError when
 * the two are on different volumes or the volume has no hard links. With
 * overwrite on, an existing destination is replaced in one step.
 */
export async function hardLink(source: string, destination: string, overwrite: boolean): Promise<void> {
  const target = overwrite ? temporaryNameFor(destination) : destination;
  try {
    await link(source, target);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "EXDEV") throw new TransferError("cross_device_link", CROSS_DEVICE_LINK_MESSAGE, { cause: error });
    if (code === "EEXIST") throw new RenameError(`Destination already exists: ${destination}`);
    if (NO_LINK_CODES.has(code ?? "")) {
      throw new TransferError("link_unsupported", LINK_UNSUPPORTED_MESSAGE, { cause: error });
    }
    throw new RenameError(`Failed to create hard link: ${errorText(error)}`, { cause: error });
  }
  if (overwrite) await commitTemporary(target, destination, true);
}

/** Only roll back our own unchanged output, and only while the original is intact. */
async function finishMove(source: string, destination: string, original: FileFingerprint, created: FileFingerprint) {
  const intact = (name: string, expected: FileFingerprint) => {
    const current = fingerprintOf(name);
    return current && unchangedSince(current, expected);
  };
  if (!intact(source, original) || !intact(destination, created)) {
    throw new RenameError(`File changed while moving: ${source}`);
  }
  try {
    await unlink(source);
  } catch (error) {
    if (intact(source, original) && intact(destination, created)) {
      await unlink(destination).catch(() => undefined);
    }
    throw new RenameError(`Failed to move file: ${errorText(error)}`, { cause: error });
  }
}

// On macOS link() follows symlinks. Recreate the link itself and keep a
// relative target pointing at the same location when the parent changes.
async function moveSymlink(source: string, destination: string, original: FileFingerprint, overwrite: boolean) {
  let target = await readlink(source);
  if (!path.isAbsolute(target) && path.dirname(source) !== path.dirname(destination)) {
    const from = await realpath(path.dirname(source));
    const to = await realpath(path.dirname(destination));
    target = path.relative(to, path.resolve(from, target));
  }
  const name = overwrite ? temporaryNameFor(destination) : destination;
  await symlink(target, name, "file");
  const created = overwrite ? await commitTemporary(name, destination, true) : fingerprintOf(name);
  if (!created) throw new RenameError(`Cannot verify symbolic link: ${destination}`);
  await finishMove(source, destination, original, created);
}

export async function moveAcrossVolumes(
  source: string,
  destination: string,
  overwrite: boolean,
  expected?: FileFingerprint,
): Promise<void> {
  try {
    const current = lstatSync(source, { bigint: true });
    const original = fingerprint(current);
    if (expected && !unchangedSince(original, expected)) {
      throw new RenameError(`File changed while moving: ${source}`);
    }
    if (current.isSymbolicLink()) return await moveSymlink(source, destination, original, overwrite);
    if (!current.isFile()) throw new RenameError(`Cannot verify regular file for move: ${source}`);
    const created = await stagedCopy(source, destination, overwrite);
    await finishMove(source, destination, original, created);
  } catch (error) {
    if (error instanceof RenameError) throw error;
    throw new RenameError(`Failed to move file: ${errorText(error)}`, { cause: error });
  }
}

/** Claim the name before releasing the original. rename() would replace a concurrent arrival. */
export async function moveFile(source: string, destination: string, overwrite = false): Promise<void> {
  try {
    const info = lstatSync(source, { bigint: true });
    const original = fingerprint(info);
    if (info.isSymbolicLink()) return await moveSymlink(source, destination, original, overwrite);
    if (overwrite) {
      try {
        return await fsRename(source, destination);
      } catch (error) {
        if (errnoCode(error) !== "EXDEV") throw error;
        return moveAcrossVolumes(source, destination, true, original);
      }
    }
    let created = original;
    try {
      await link(source, destination);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EXDEV") return moveAcrossVolumes(source, destination, false, original);
      if (!NO_LINK_CODES.has(code ?? "")) throw error;
      if (await claimAndRename(source, destination, original)) return;
      // The volume can neither link nor rename the file: copy it.
      created = await copyExclusive(source, destination, original);
    }
    await finishMove(source, destination, original, created);
  } catch (error) {
    if (error instanceof RenameError) throw error;
    if (errnoCode(error) === "EEXIST") throw new RenameError(`Destination already exists: ${destination}`);
    throw new RenameError(`Failed to rename file: ${errorText(error)}`, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Undo of one file
// ---------------------------------------------------------------------------

/**
 * Why undo left a file alone:
 * - "changed": the file at the new name is not the one the app put there
 *   (replaced or edited since)
 * - "original_missing": a copy or link whose original cannot be verified, so removing
 *   it could lose the only copy
 * - "renamed_later": an entry recorded before fingerprints existed whose
 *   file a later rename in the history also touched; undo that one first
 */
export type UndoKeptReason = "changed" | "original_missing" | "renamed_later";

/** A file that undo left where it is. */
export interface UndoKeptFile {
  /** The file at its new name (left alone). */
  path: string;
  reason: UndoKeptReason;
}

/** What undoing one file did. */
export type UndoFileOutcome =
  | { kind: "restored" }
  | { kind: "missing" }
  | { kind: "kept"; reason: UndoKeptReason }
  | { kind: "failed"; message: string };

/** One file to undo: where it was, where the app put it, and how. */
export interface UndoFileRecord {
  sourceFingerprint?: FileFingerprint;
  source: string;
  destination: string;
  /** Absent: a move. */
  transfer?: Exclude<TransferMode, "move">;
  fingerprint?: FileFingerprint;
}

export interface UndoFileOptions {
  /** Moves the file back (a FileRenamer with overwrite off, so nothing is replaced). */
  moveBack: (from: string, to: string, current?: FileFingerprint) => Promise<void>;
  /**
   * Paths a more recent history entry touched. Used only for records
   * without a fingerprint (written by older versions), which cannot
   * otherwise tell their file from another one put at the same path.
   */
  touchedLater?: ReadonlySet<string>;
}

/** Normalized key for `touchedLater` sets. */
export function historyPathKey(p: string): string {
  return path.normalize(p);
}

/**
 * Undo one transferred file:
 * - a move is moved back, if the file at the new name is still the one the
 *   app moved (its device and inode match the fingerprint);
 * - a copy is deleted, only if it is unchanged since it was made (device,
 *   inode, size, and modification time) and the original is verifiably unchanged;
 * - a hard link is deleted, only if it is still the link the app made and
 *   the original name still refers to the same data.
 * The original is never touched by undoing a copy or link.
 */
export async function undoTransferredFile(
  record: UndoFileRecord,
  options: UndoFileOptions,
): Promise<UndoFileOutcome> {
  const { source, destination } = record;
  let current: FileFingerprint | undefined;
  try {
    const s = await lstat(destination, { bigint: true });
    if (!s.isFile() && !s.isSymbolicLink()) return { kind: "kept", reason: "changed" };
    current = fingerprint(s);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "missing" };
    return { kind: "failed", message: `Cannot inspect ${path.basename(destination)}: ${errorText(error)}` };
  }

  const recorded = record.fingerprint;
  if (!recorded && options.touchedLater?.has(historyPathKey(destination))) {
    return { kind: "kept", reason: "renamed_later" };
  }

  if (!record.transfer) {
    if (recorded && !sameFileIdentity(current, recorded)) return { kind: "kept", reason: "changed" };
    try {
      await options.moveBack(destination, source, current);
      return { kind: "restored" };
    } catch (error) {
      if (!(error instanceof RenameError)) throw error;
      return { kind: "failed", message: error.message };
    }
  }

  // A copy or a link: never removed without proof that it is ours.
  if (!recorded) return { kind: "kept", reason: "changed" };
  let sourceInfo: BigIntStats;
  try {
    sourceInfo = lstatSync(source, { bigint: true });
  } catch {
    return { kind: "kept", reason: "original_missing" };
  }
  const original = fingerprint(sourceInfo);
  if (record.transfer === "copy") {
    if (!unchangedSince(current, recorded)) return { kind: "kept", reason: "changed" };
    if (!sourceInfo.isFile() || !record.sourceFingerprint || !unchangedSince(original, record.sourceFingerprint) ||
        sameFileIdentity(original, current)) {
      return { kind: "kept", reason: "original_missing" };
    }
  } else {
    if (!sameFileIdentity(current, recorded)) return { kind: "kept", reason: "changed" };
    if (!sameFileIdentity(original, current)) return { kind: "kept", reason: "original_missing" };
  }
  try {
    await unlink(destination);
    return { kind: "restored" };
  } catch (error) {
    return { kind: "failed", message: `Failed to remove ${path.basename(destination)}: ${errorText(error)}` };
  }
}
