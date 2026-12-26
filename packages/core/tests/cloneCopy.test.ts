/**
 * Copies that share their data with the original on macOS (`cp -c`), and
 * everything that must be the same as with a plain copy. `execFile` is
 * wrapped to count the clones and to make them fail. The clone itself only
 * happens on macOS with the temporary folder on APFS (its normal place).
 */

import { execFileSync } from "node:child_process";
import { closeSync, ftruncateSync, lstatSync, openSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({
  calls: [] as string[][],
  /** Runs instead of the real program when set. */
  instead: undefined as undefined | ((args: string[]) => Error | null),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  return {
    ...actual,
    execFile: (file: string, args: string[], callback: Callback) => {
      spawned.calls.push([file, ...args]);
      if (spawned.instead) return void callback(spawned.instead(args), "", "");
      return actual.execFile(file, args, callback);
    },
  };
});

const { CLONE_MIN_BYTES } = await import("../src/cloneCopy");
const { fingerprintOf, moveAcrossVolumes, safeCopy, undoTransferredFile } = await import("../src/transfer");
const { fileSource, fingerprintFile, rewriteFile } = await import("../src/tags/rewrite");

let dir: string;
let out: string;

beforeEach(async () => {
  spawned.calls = [];
  spawned.instead = undefined;
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-clone-"));
  out = path.join(dir, "out");
  await mkdir(out);
});

afterEach(async () => {
  if (process.platform === "darwin") execFileSync("/usr/bin/chflags", ["-R", "0", dir]);
  await rm(dir, { recursive: true, force: true });
});

const BIG = Buffer.alloc(CLONE_MIN_BYTES + 12_345, "TidyTitles ");
const MTIME = new Date("2020-03-04T05:06:07.891Z");

async function file(name: string, data: Buffer | string = BIG): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, data);
  await utimes(p, MTIME, MTIME);
  return p;
}

const sameData = async (p: string, data: Buffer = BIG) => (await readFile(p)).equals(data);

describe("any platform", () => {
  it("copies small files without starting a program", async () => {
    const small = Buffer.alloc(CLONE_MIN_BYTES - 1, "x");
    const src = await file("a.mkv", small);
    await safeCopy(src, path.join(out, "b.mkv"), false);
    expect(await sameData(path.join(out, "b.mkv"), small)).toBe(true);
    expect(spawned.calls).toEqual([]);
  });

  it("makes a big copy that is complete, independent, and as old as the original", async () => {
    const src = await file("a.mkv");
    const copy = path.join(out, "b.mkv");
    await safeCopy(src, copy, false);
    expect(await readdir(out)).toEqual(["b.mkv"]);
    expect(await sameData(copy)).toBe(true);
    expect(Math.abs(statSync(copy).mtimeMs - MTIME.getTime())).toBeLessThan(2);
    expect(statSync(copy).ino).not.toBe(statSync(src).ino);
    const handle = await open(copy, "r+");
    await handle.write(Buffer.from("CHANGED"), 0, 7, 0);
    await handle.close();
    expect(await sameData(src)).toBe(true);
  });

  it("never replaces an existing file with a big copy", async () => {
    const src = await file("a.mkv");
    await writeFile(path.join(out, "b.mkv"), "MINE");
    await expect(safeCopy(src, path.join(out, "b.mkv"), false)).rejects.toThrow("already exists");
    expect(await readFile(path.join(out, "b.mkv"), "utf8")).toBe("MINE");
    expect(await readdir(out)).toEqual(["b.mkv"]);
  });

  it("undoes a big copy, and keeps one that was changed", async () => {
    const src = await file("a.mkv");
    const copy = path.join(out, "b.mkv");
    const undo = async (fingerprint: ReturnType<typeof fingerprintOf>) =>
      undoTransferredFile(
        { source: src, destination: copy, transfer: "copy", fingerprint, sourceFingerprint: fingerprintOf(src) },
        { moveBack: async () => {} },
      );
    await safeCopy(src, copy, false);
    const recorded = fingerprintOf(copy);
    await utimes(copy, new Date(), new Date());
    expect(await undo(recorded)).toEqual({ kind: "kept", reason: "changed" });
    expect(await undo(fingerprintOf(copy))).toEqual({ kind: "restored" });
    expect(await readdir(out)).toEqual([]);
    expect(await sameData(src)).toBe(true);
  });
});

describe.runIf(process.platform === "darwin")("clones on macOS", () => {
  it("clones a big file once, for a copy and for a tag rewrite", async () => {
    const src = await file("a.mkv");
    await safeCopy(src, path.join(out, "b.mkv"), false);
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0]!.slice(0, 4)).toEqual(["/bin/cp", "-c", "-n", "--"]);

    const handle = await open(src, "r");
    const plan = {
      size: BIG.length,
      segments: [
        { kind: "bytes" as const, data: Buffer.from("NEW!") },
        { kind: "copy" as const, start: 4, end: BIG.length },
      ],
    };
    await rewriteFile(src, fileSource(handle, BIG.length), await fingerprintFile(src), plan, async () => {});
    await handle.close();
    expect(spawned.calls).toHaveLength(2);
    expect(await sameData(src, Buffer.concat([Buffer.from("NEW!"), BIG.subarray(4)]))).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["a.mkv", "out"]);
  });

  it.each([
    ["fails halfway", (temp: string) => (writeFileSync(temp, "PART"), new Error("cp: No space left on device"))],
    ["is not there", () => new Error("spawn /bin/cp ENOENT")],
    ["reports success without a file", () => null],
    ["reports success with a short file", (temp: string) => (writeFileSync(temp, "PART"), null)],
  ])("copies the plain way when cp %s", async (_what, instead) => {
    const src = await file("a.mkv");
    spawned.instead = (args) => instead(args.at(-1)!);
    await safeCopy(src, path.join(out, "b.mkv"), false);
    expect(spawned.calls).toHaveLength(1);
    expect(await sameData(path.join(out, "b.mkv"))).toBe(true);
    expect(await readdir(out)).toEqual(["b.mkv"]);
  });

  it.each(["uchg", "uappnd"])("copies a locked file (%s) to one that is not locked", async (flag) => {
    const src = await file("a.mkv");
    execFileSync("/usr/bin/chflags", [flag, src]);
    const copy = path.join(out, "b.mkv");
    await safeCopy(src, copy, false);
    expect(spawned.calls).toEqual([]);
    expect(await readdir(out)).toEqual(["b.mkv"]);
    expect(execFileSync("/usr/bin/stat", ["-f", "%Sf", copy]).toString().trim()).toBe("-");
    // The original of a move across volumes cannot be deleted; nothing is left behind.
    await expect(moveAcrossVolumes(src, path.join(out, "c.mkv"), false)).rejects.toThrow("Failed to move");
    expect(await readdir(out)).toEqual(["b.mkv"]);
  });

  it("does not clone a file without data on the disk", async () => {
    const src = path.join(dir, "sparse.mkv");
    const fd = openSync(src, "w");
    ftruncateSync(fd, CLONE_MIN_BYTES * 2);
    closeSync(fd);
    expect(statSync(src).blocks).toBe(0);
    await safeCopy(src, path.join(out, "b.mkv"), false);
    expect(spawned.calls).toEqual([]);
    expect(statSync(path.join(out, "b.mkv")).size).toBe(CLONE_MIN_BYTES * 2);
  });

  it("follows a symlink and takes names that look like options", async () => {
    await file("-R real.mkv");
    await symlink("-R real.mkv", path.join(dir, "-link.mkv"));
    const cwd = process.cwd();
    // Relative, so that the program really sees a leading "-".
    process.chdir(dir);
    try {
      await safeCopy("-link.mkv", "-n.mkv", false);
    } finally {
      process.chdir(cwd);
    }
    expect(spawned.calls).toHaveLength(1);
    expect(lstatSync(path.join(dir, "-n.mkv")).isFile()).toBe(true);
    expect(await sameData(path.join(dir, "-n.mkv"))).toBe(true);
  });
});
