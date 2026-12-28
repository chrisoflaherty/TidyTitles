import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, rename as fsRename } from "node:fs/promises";
import path from "node:path";
import { mapConcurrent } from "./concurrency";
import { RenameError } from "./errors";
import { verifyWindowsCaseRename } from "./windowsCaseRename";
import {
  CROSS_DEVICE_LINK_MESSAGE,
  LINK_UNSUPPORTED_MESSAGE,
  TransferError,
  crossesVolumes,
  fingerprintOf,
  hardLink,
  moveFile,
  unchangedSince,
  type FileFingerprint,
  safeCopy,
  undoTransferredFile,
  type TransferMode,
} from "./transfer";
import {
  willOverwrite,
  type AssociatedFileRename,
  type RenameOperation,
} from "./models";

/** Progress callback: receives (current, total, message); current is 1-based. */
export type ProgressCallback = (
  current: number,
  total: number,
  message: string,
) => void;

export interface FileRenamerOptions {
  /** If true, validate but do not rename anything. Default false. */
  dryRun?: boolean;
  /** If true, overwrite existing destination files. Default false. */
  overwrite?: boolean;
  /** How `execute` gets files to their destination. Default "move". */
  transferMode?: TransferMode;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True when `source` and `destination` differ only in letter case (or Unicode
 * normalization) and refer to the same directory entry. Two distinct links
 * to one file on a case-sensitive volume must still count as a conflict.
 */
export function isCaseOnlyRename(source: string, destination: string): boolean {
  if (source === destination) return false;
  const fold = (p: string) => path.normalize(p).normalize("NFC").toLowerCase();
  if (fold(source) !== fold(destination)) return false;
  try {
    const a = lstatSync(source, { bigint: true });
    const b = lstatSync(destination, { bigint: true });
    if (a.dev !== b.dev || a.ino !== b.ino) return false;
    if (a.ino !== 0n && a.nlink === 1n && b.nlink === 1n) return true;
    // Native realpath preserves distinct hard-link names but follows symlinks.
    return a.isFile() && b.isFile() && realpathSync.native(source) === realpathSync.native(destination);
  } catch {
    return false;
  }
}

/**
 * A stable identity (device and inode) for the file or link at `p`, or
 * undefined when nothing is there. Links are not followed: renaming a link
 * moves the link, and overwriting one does not touch its target.
 */
function fileIdentity(p: string): string | undefined {
  try {
    const s = lstatSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
}

/**
 * Files whose identity is read at once before a batch that overwrites. Node
 * answers file questions on four threads shared by the whole app: when a
 * network share stops answering, two stay free for everything else.
 */
const CONCURRENT_IDENTITY_READS = 2;

/** `fileIdentity` without blocking: on a network share, each answer can take a request. */
async function readFileIdentity(p: string): Promise<string | undefined> {
  try {
    const s = await lstat(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
}

async function ensureParent(destination: string): Promise<void> {
  try {
    await mkdir(path.dirname(destination), { recursive: true });
  } catch (error) {
    throw new RenameError(`Failed to create directory ${path.dirname(destination)}: ${errorText(error)}`, { cause: error });
  }
}

function checkSource(source: string, expected?: FileFingerprint): void {
  try {
    const info = lstatSync(source);
    if (!info.isFile() && !info.isSymbolicLink()) throw new RenameError(`Not a file: ${source}`);
  } catch (error) {
    if (error instanceof RenameError) throw error;
    throw new RenameError(`Cannot inspect source: ${source}`, { cause: error });
  }
  if (!expected) return;
  const current = fingerprintOf(source);
  if (!current || !unchangedSince(current, expected)) {
    throw new RenameError(`Source changed after planning: ${source}`);
  }
}

/** Skip message for an operation whose destination is another file of the same batch. */
export const BATCH_OVERWRITE_MESSAGE = "Would overwrite another file in this batch";

/** Handles file renaming operations. */
export class FileRenamer {
  dryRun: boolean;
  overwrite: boolean;
  /** How `execute` gets files to their destination (`rename` always moves). */
  transferMode: TransferMode;

  constructor({ dryRun = false, overwrite = false, transferMode = "move" }: FileRenamerOptions = {}) {
    this.dryRun = dryRun;
    this.overwrite = overwrite;
    this.transferMode = transferMode;
  }

  /**
   * Get one file to `destination` in the current transfer mode, creating
   * the destination folder. "move" is `rename`; "copy" and "hardlink" leave
   * the source untouched.
   *
   * @throws TransferError for a hard link across volumes or on a volume
   *   without hard links; RenameError for everything `rename` refuses.
   */
  async transfer(source: string, destination: string, expected?: FileFingerprint): Promise<void> {
    if (this.transferMode === "move") {
      await this.rename(source, destination, expected);
      return;
    }
    if (!existsSync(source)) {
      throw new RenameError(`Source file does not exist: ${source}`);
    }
    if (existsSync(destination) && !this.overwrite) {
      throw new RenameError(`Destination already exists: ${destination}`);
    }
    if (this.transferMode === "hardlink" && crossesVolumes(source, destination)) {
      throw new TransferError("cross_device_link", CROSS_DEVICE_LINK_MESSAGE);
    }
    if (this.dryRun) return;

    await ensureParent(destination);
    checkSource(source, expected);
    if (this.transferMode === "copy") await safeCopy(source, destination, this.overwrite);
    else await hardLink(source, destination, this.overwrite);
  }

  /**
   * Rename (move) a single file, creating the destination directory if
   * needed. Falls back to copy + delete for cross-device moves (EXDEV).
   *
   * @throws RenameError when the source is missing, the destination exists
   *   and overwrite is off, or the filesystem operation fails.
   */
  async rename(source: string, destination: string, expected?: FileFingerprint): Promise<void> {
    if (!existsSync(source)) {
      throw new RenameError(`Source file does not exist: ${source}`);
    }

    const caseOnly = isCaseOnlyRename(source, destination);

    if (!caseOnly && existsSync(destination) && !this.overwrite) {
      throw new RenameError(`Destination already exists: ${destination}`);
    }

    if (this.dryRun) return;

    if (!caseOnly) await ensureParent(destination);
    checkSource(source, expected);

    if (caseOnly) {
      // Both spellings name one entry. Two ordinary moves would copy
      // the file twice on linkless disks and could strand the original.
      try {
        await fsRename(source, destination);
        if (process.platform === "win32") await verifyWindowsCaseRename(source, destination);
      } catch (error) {
        if (error instanceof RenameError) throw error;
        throw new RenameError(`Failed to rename file: ${errorText(error)}`, { cause: error });
      }
      return;
    }
    await moveFile(source, destination, this.overwrite);
  }

  private sameTarget(source: string, destination: string): boolean {
    const target = fileIdentity(destination);
    return target !== undefined && target === fileIdentity(source) &&
      (this.transferMode !== "move" || !isCaseOnlyRename(source, destination));
  }

  /**
   * Rename associated files. Returns error messages ("name: reason"), empty
   * when all succeeded, and the files that were actually moved.
   */
  private async renameAssociatedFiles(
    associated: AssociatedFileRename[],
    batchFiles: Set<string>,
  ): Promise<{ errors: string[]; moved: AssociatedFileRename[] }> {
    const errors: string[] = [];
    const moved: AssociatedFileRename[] = [];
    for (const assoc of associated) {
      try {
        if (this.clobbersBatchFile(assoc.source, assoc.destination, batchFiles)) {
          throw new RenameError(BATCH_OVERWRITE_MESSAGE);
        }
        if (this.sameTarget(assoc.source, assoc.destination)) {
          throw new RenameError("Source and destination are the same");
        }
        await this.transferFile(assoc, batchFiles);
        moved.push(assoc);
      } catch (error) {
        if (!(error instanceof RenameError)) throw error;
        errors.push(`${path.basename(assoc.source)}: ${error.message}`);
      }
    }
    return { errors, moved };
  }

  /**
   * True when overwriting is on and `destination` is a different file that
   * in this batch (still at its old name, or already at its new one).
   * Overwriting it would destroy a file the user is renaming, not one they
   * agreed to replace. (With overwrite off, `rename` refuses any existing
   * destination anyway.)
   */
  private clobbersBatchFile(source: string, destination: string, batchFiles: Set<string>): boolean {
    if (!this.overwrite) return false;
    const target = fileIdentity(destination);
    return target !== undefined && target !== fileIdentity(source) && batchFiles.has(target);
  }

  private async transferFile(
    file: Pick<RenameOperation, "source" | "destination" | "transfer" | "expectedSource">,
    batchFiles: Set<string>,
  ): Promise<void> {
    const mode = this.transferMode;
    const sourceFingerprint = mode === "copy" ? fingerprintOf(file.source) : undefined;
    await this.transfer(file.source, file.destination, file.expectedSource ?? sourceFingerprint);
    if (this.dryRun) return;
    const fingerprint = fingerprintOf(file.destination);
    file.transfer = { mode, ...(fingerprint && { fingerprint }), ...(sourceFingerprint && { sourceFingerprint }) };
    if (fingerprint) batchFiles.add(`${fingerprint.dev}:${fingerprint.ino}`);
  }

  /**
   * Execute a batch of rename operations. Operations are updated in place and
   * the same array is returned.
   *
   * Only "pending" operations run. Each one ends as:
   * - "skipped" with "Source and destination are the same"
   * - "skipped" with "Would overwrite existing file" (overwrite off)
   * - "skipped" with BATCH_OVERWRITE_MESSAGE (overwrite on, but the
   *   destination is another file this batch moves)
   * - "completed" (errorMessage "Associated files: ..." if some associated
   *   files failed; the main file still counts as renamed, and
   *   `associatedFiles` is narrowed to the files that actually moved, so
   *   history and undo never touch the others)
   * - "failed" with the RenameError message
   */
  async execute(
    operations: RenameOperation[],
    progressCallback?: ProgressCallback,
  ): Promise<RenameOperation[]> {
    const total = operations.length;

    // Every file in this batch, so no operation overwrites another one's
    // source (a swap or chain of names) or result. That includes files whose
    // own operation is already skipped (for example a correctly named file
    // that another file in the batch also maps onto): the user listed them,
    // so "overwrite" must not destroy them. Only overwriting needs the set
    // (see `clobbersBatchFile`), and it is complete before the first move.
    const batchFiles = new Set<string>();
    if (this.overwrite) {
      const sources = operations.flatMap((op) => [op.source, ...op.associatedFiles.map((a) => a.source)]);
      for (const id of await mapConcurrent(sources, CONCURRENT_IDENTITY_READS, readFileIdentity)) {
        if (id !== undefined) batchFiles.add(id);
      }
    }

    for (const [i, op] of operations.entries()) {
      progressCallback?.(i + 1, total, `Renaming: ${path.basename(op.source)}`);

      if (op.status !== "pending") continue;

      if (path.normalize(op.source) === path.normalize(op.destination)) {
        op.status = "skipped";
        op.errorMessage = "Source and destination are the same";
        continue;
      }

      if (
        willOverwrite(op) &&
        !this.overwrite &&
        !isCaseOnlyRename(op.source, op.destination)
      ) {
        op.status = "skipped";
        op.errorMessage = "Would overwrite existing file";
        continue;
      }

      if (this.clobbersBatchFile(op.source, op.destination, batchFiles)) {
        op.status = "skipped";
        op.errorMessage = BATCH_OVERWRITE_MESSAGE;
        continue;
      }

      // Another name for the very same file (a hard link made earlier):
      // there is nothing to transfer, and replacing it would be a no-op
      // that leaves a temporary name behind.
      // A case-only change can't give a copy or link a name of its own on a
      // case-insensitive volume either.
      if (this.sameTarget(op.source, op.destination)) {
        op.status = "skipped";
        op.errorMessage = "Source and destination are the same";
        continue;
      }

      try {
        await this.transferFile(op, batchFiles);

        if (op.associatedFiles.length > 0) {
          const { errors, moved } = await this.renameAssociatedFiles(
            op.associatedFiles,
            batchFiles,
          );
          if (errors.length > 0) {
            op.errorMessage = `Associated files: ${errors.join("; ")}`;
            op.associatedFiles = moved;
          }
        }

        op.status = "completed";
      } catch (error) {
        if (error instanceof TransferError) {
          // Nothing was created; the file is skipped with a typed reason.
          op.status = "skipped";
          op.errorMessage =
            error.reason === "cross_device_link" ? CROSS_DEVICE_LINK_MESSAGE : LINK_UNSUPPORTED_MESSAGE;
          continue;
        }
        if (!(error instanceof RenameError)) throw error;
        op.status = "failed";
        op.errorMessage = error.message;
      }
    }

    return operations;
  }

  /**
   * Undo a batch of rename operations, in reverse order. Only "completed"
   * operations are undone: associated files first (in reverse), then the main
   * file. An undone operation goes back to "pending"; a failed undo keeps its
   * status and gets errorMessage "Undo failed: ...".
   */
  async undo(
    operations: RenameOperation[],
    progressCallback?: ProgressCallback,
  ): Promise<RenameOperation[]> {
    const total = operations.length;
    const reversed = [...operations].reverse();

    for (const [i, op] of reversed.entries()) {
      progressCallback?.(i + 1, total, `Undoing: ${path.basename(op.destination)}`);

      if (op.status !== "completed") continue;

      if (this.dryRun) continue;
      const problems: string[] = [];
      for (const file of [op, ...op.associatedFiles].reverse()) {
        const problem = await this.undoFile(file);
        if (problem) problems.push(problem);
      }
      if (problems.length === 0) op.status = "pending";
      else op.errorMessage = `Undo failed: ${problems.join("; ")}`;
    }
    return operations;
  }

  private async undoFile(file: Pick<RenameOperation, "source" | "destination" | "transfer">): Promise<string | undefined> {
    const mode = file.transfer?.mode;
    const outcome = await undoTransferredFile(
      {
        source: file.source,
        destination: file.destination,
        transfer: mode === "copy" || mode === "hardlink" ? mode : undefined,
        fingerprint: file.transfer?.fingerprint,
        sourceFingerprint: file.transfer?.sourceFingerprint,
      },
      { moveBack: (from, to, current) => new FileRenamer().rename(from, to, current) },
    );
    if (outcome.kind === "failed") return outcome.message;
    if (outcome.kind === "missing" && (!mode || mode === "move")) return `Source file does not exist: ${file.destination}`;
    if (outcome.kind === "kept") return `${path.basename(file.destination)}: left in place (${outcome.reason})`;
    return undefined;
  }
}
