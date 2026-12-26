/**
 * Reading and rewriting tags in music files, for the formats TidyTitles can
 * write: MP3 (ID3v2.3/2.4), FLAC, MP4 audio (.m4a), Ogg Vorbis, and Ogg
 * Opus. See the handler of each format for what it keeps and what it
 * refuses.
 */

import { open } from "node:fs/promises";
import path from "node:path";
import { parseFlac } from "./flac";
import { parseMp3 } from "./id3";
import { parseMp4 } from "./mp4";
import { parseOgg } from "./ogg";
import { fileSource, fingerprintFile, fingerprintFromStat, rewriteFile, RewriteError, type RewriteHooks } from "./rewrite";
import { unchangedSince, type FileFingerprint } from "../transfer";
import { TAG_FIELDS, type FieldChanges, type ParsedTags } from "./types";

export * from "./types";
export { RewriteError, fingerprintFromStat, type RewriteFailure, type RewriteHooks } from "./rewrite";

const parsers = new Map([
  [".mp3", parseMp3],
  [".flac", parseFlac],
  [".m4a", parseMp4],
  [".ogg", parseOgg],
  [".oga", parseOgg],
  [".opus", parseOgg],
]);

/** File extensions whose tags can be written. */
export const TAG_WRITE_EXTENSIONS: ReadonlySet<string> = new Set(parsers.keys());

function parserFor(filePath: string) {
  return parsers.get(path.extname(filePath).toLowerCase());
}

export function canWriteTags(filePath: string): boolean {
  return parserFor(filePath) !== undefined;
}

/**
 * Read the writable tags of a file, as the format of its extension (or of
 * `formatOf`, a path whose extension names the format).
 * @throws TagLayoutError, or a filesystem error.
 */
export async function readTags(filePath: string, formatOf: string = filePath): Promise<ParsedTags> {
  const parse = parserFor(formatOf);
  if (!parse) throw new Error(`Tags of ${path.extname(formatOf)} files cannot be written`);
  const handle = await open(filePath, "r");
  try {
    const { size } = await handle.stat();
    return await parse(fileSource(handle, size));
  } finally {
    await handle.close();
  }
}

export interface ApplyTagChangesResult {
  /** The tags as they were before. */
  before: ParsedTags;
  /** The file after the rewrite. */
  fingerprint: FileFingerprint;
}

/**
 * Rewrite `filePath` with `changes` (safely: see rewrite.ts). Every field
 * not in `changes` keeps its exact entries; afterward the rewritten file is
 * parsed again and must show `expect` (the changed fields' entries, or the
 * values written) before it replaces the original.
 * @throws TagLayoutError, RewriteError, or a filesystem error; the file is
 *   then unchanged.
 */
export async function applyTagChanges(
  filePath: string,
  changes: (current: ParsedTags) => FieldChanges,
  options: { expected?: FileFingerprint; targetRegionSize?: number; restoreMtimeNs?: string; hooks?: RewriteHooks } = {},
): Promise<ApplyTagChangesResult> {
  const parse = parserFor(filePath);
  if (!parse) throw new Error(`Tags of ${path.extname(filePath)} files cannot be written`);
  const before = options.expected ?? (await fingerprintFile(filePath));
  const handle = await open(filePath, "r");
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await handle.close();
    }
  };
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink > 1n || !unchangedSince(fingerprintFromStat(opened), before)) {
      throw new RewriteError("changed_during_write", "The file changed before its tags could be written");
    }
    const source = fileSource(handle, Number(opened.size));
    const current = await parse(source);
    const wanted = changes(current);
    const plan = current.plan(wanted, options.targetRegionSize !== undefined ? { targetRegionSize: options.targetRegionSize } : {});
    const fingerprint = await rewriteFile(
      filePath,
      source,
      before,
      plan,
      async (temp) => {
        const after = await readTags(temp, filePath);
        checkResult(current, after, wanted);
      },
      options.hooks,
      close,
      options.restoreMtimeNs,
    );
    return { before: current, fingerprint };
  } finally {
    await close();
  }
}

function sameEntries(a: readonly Buffer[], b: readonly Buffer[]): boolean {
  return a.length === b.length && a.every((x, i) => x.equals(b[i]!));
}

/** The rewritten file must hold the changes, and every other field exactly as before. */
function checkResult(before: ParsedTags, after: ParsedTags, changes: FieldChanges): void {
  if (after.format !== before.format) throw new Error("the format changed");
  for (const field of TAG_FIELDS) {
    const change = changes[field];
    if (!change) {
      if (!sameEntries(before.raw[field], after.raw[field])) throw new Error(`${field} changed unexpectedly`);
    } else if (change.kind === "raw") {
      if (!sameEntries(change.entries, after.raw[field])) throw new Error(`${field} was not restored`);
    } else {
      const want = JSON.stringify(change.values[field] ?? null);
      const got = JSON.stringify(after.values[field] ?? null);
      if (want !== got) throw new Error(`${field} reads back as ${got}, not ${want}`);
    }
  }
}
