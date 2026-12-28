/** Drive letters and mount points stay the same while the OS reassigns the device number. */
import { existsSync } from "node:fs";
import { link, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigService, type HistoryOperation } from "../src/config";
import { undoLastRename } from "../src/session";
import { fingerprintOf } from "../src/transfer";
import * as volumes from "../src/volumes";
import { touch } from "./fakes";

const volumeId = "ab123400-1234-1234-1234-123456789abc";
let dir: string;
let config: ConfigService;
let dev: string;
let previous: string;
let ids: Map<string, string>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-volumes-"));
  config = new ConfigService({ configDir: path.join(dir, "config"), cacheDir: path.join(dir, "cache"), env: {} });
  dev = fingerprintOf(dir)!.dev;
  previous = String(BigInt(dev) + 1n);
  ids = new Map([[dev, volumeId]]);
  vi.spyOn(volumes, "volumeIds").mockImplementation(async () => ids);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function recorded(file: string) {
  return { ...fingerprintOf(file)!, dev: previous, volumeId };
}

async function moved(name = "movie.mkv"): Promise<HistoryOperation> {
  const destination = await touch(dir, name, "movie");
  return { source: path.join(dir, "old-" + name), destination, fingerprint: recorded(destination), associatedFiles: [] };
}

describe("undo after reconnecting storage", () => {
  it.skipIf(process.platform === "win32")("records one volume lookup per batch, including sidecars and metadata", async () => {
    const op = await moved();
    op.associatedFiles.push(await moved("movie.srt"));
    op.tags = { format: "mp3", regionSize: 10, fields: {}, fingerprint: { ...op.fingerprint! } };
    op.createdFiles = [{ kind: "movie", path: "test.nfo", fingerprint: { ...op.fingerprint! } }];
    const copy = await moved("copy.mkv");
    copy.transfer = "copy";
    copy.sourceFingerprint = { ...copy.fingerprint! };
    for (const f of [op.fingerprint, op.associatedFiles[0]!.fingerprint, op.tags.fingerprint,
      op.createdFiles[0]!.fingerprint, copy.fingerprint, copy.sourceFingerprint]) delete f!.volumeId;
    ids = new Map([[previous, volumeId]]);
    await config.saveHistory([op, copy]);
    expect(volumes.volumeIds).toHaveBeenCalledTimes(1);
    const [a, b] = await config.getLastOperations();
    for (const f of [a!.fingerprint, a!.associatedFiles[0]!.fingerprint, a!.tags!.fingerprint,
      a!.createdFiles![0]!.fingerprint, b!.fingerprint, b!.sourceFingerprint]) expect(f?.volumeId).toBe(volumeId);
    expect(op.fingerprint!.volumeId).toBeUndefined();
  });

  it("restores moves and sidecars once, removes unchanged NFOs and announces the new identity", async () => {
    const op = await moved();
    const sub = await moved("film.srt");
    op.associatedFiles.push(sub);
    const nfo = await touch(dir, "film.nfo", "info");
    op.createdFiles = [{ path: nfo, kind: "movie", fingerprint: recorded(nfo) }];
    await config.saveHistory([op]);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1, failed: 0 });
    for (const file of [op, sub]) {
      expect(await readFile(file.source, "utf8")).toBe("movie");
      expect(existsSync(file.destination)).toBe(false);
    }
    expect(existsSync(nfo)).toBe(false);
    expect((await config.restoredIdentities()).some((id) => id.startsWith(dev + ":"))).toBe(true);
    expect(await config.loadHistory()).toEqual([]);
  });

  it.each(["offline", "another drive", "duplicate ID", "unknown inode"] as const)("keeps history when unverified (%s)", async (why) => {
    const op = await moved();
    if (why === "offline") ids.clear();
    if (why === "another drive") {
      op.fingerprint!.dev = dev; // even the device and inode match
      ids.set(dev, "00000001");
    }
    if (why === "duplicate ID") ids.set(previous, volumeId);
    if (why === "unknown inode") op.fingerprint!.ino = "0";
    await config.saveHistory([op]);
    const before = await config.loadHistory();
    const result = await undoLastRename(config);
    expect(result.items[0]!.kept).toEqual([{ path: op.destination, reason: "volume_unavailable" }]);
    expect(await readFile(op.destination, "utf8")).toBe("movie");
    expect(await config.loadHistory()).toEqual(before);
  });

  it("keeps only the offline operation in a mixed batch and retries when the drive returns", async () => {
    const offline = await moved();
    const local = await moved("local.mkv");
    local.fingerprint = fingerprintOf(local.destination);
    ids.clear();
    await config.saveHistory([offline, local]);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1, kept: 1 });
    expect(await config.getLastOperations()).toEqual([offline]);
    ids.set(dev, volumeId);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1 });
    expect(await readFile(offline.source, "utf8")).toBe("movie");
    expect(await config.loadHistory()).toEqual([]);
  });

  it.each(["edited", "replaced", "legacy"] as const)("never relaxes file checks (%s)", async (why) => {
    const op = await moved();
    if (why === "legacy") delete op.fingerprint!.volumeId;
    await config.saveHistory([op]);
    if (why === "edited") await writeFile(op.destination, "changed size");
    if (why === "replaced") await rename(await touch(dir, "other.mkv", "other"), op.destination);
    expect(await undoLastRename(config)).toMatchObject({ undone: 0, kept: 1 });
    expect(existsSync(op.destination)).toBe(true);
    expect(existsSync(op.source)).toBe(false);
  });

  it.each(["copy", "hardlink"] as const)("verifies both paths before undoing a %s", async (mode) => {
    const op = await moved();
    op.transfer = mode;
    if (mode === "hardlink") await link(op.destination, op.source);
    else {
      await writeFile(op.source, "movie");
      op.sourceFingerprint = recorded(op.source);
    }
    await config.saveHistory([op]);
    const away = path.join(dir, "away");
    await rename(op.source, away);
    expect(await undoLastRename(config)).toMatchObject({ kept: 1 });
    expect(existsSync(op.destination)).toBe(true);
    await rename(away, op.source);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1 });
    expect(await readFile(op.source, "utf8")).toBe("movie");
    expect(existsSync(op.destination)).toBe(false);
  });
});
