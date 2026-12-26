/**
 * Copies that share their data with the original on macOS (`cp -c`), and
 * everything that must be the same as with a plain copy. `execFile` is
 * wrapped to count the clones and to make them fail. The clone itself only
 * happens on macOS with the temporary folder on APFS (its normal place).
 */

import { execFileSync } from "node:child_process";
import { closeSync, ftruncateSync, linkSync, lstatSync, openSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({
  calls: [] as string[][],
  /** Runs instead of the real program when set, unless it returns undefined. */
  instead: undefined as undefined | ((file: string, args: string[]) => Error | null | undefined),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  type Callback = (error: Error | null, stdout: string, stderr: string) => void;
  return {
    ...actual,
    execFile: (file: string, args: string[], options: object, callback: Callback) => {
      spawned.calls.push([file, ...args]);
      const result = spawned.instead?.(file, args);
      if (result !== undefined) return void callback(result, "", "");
      return actual.execFile(file, args, options, callback);
    },
  };
});

const { CLONE_MIN_BYTES, CLONE_MIN_BYTES_SYNCED } = await import("../src/cloneCopy");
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

const clones = () => spawned.calls.filter(([program]) => program === "/bin/cp");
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
  it("clones a big file once for a copy", async () => {
    await safeCopy(await file("a.mkv"), path.join(out, "b.mkv"), false);
    expect(clones()).toHaveLength(1);
    expect(clones()[0]!.slice(0, 3)).toEqual(["/bin/cp", "-c", "-n"]);
  });

  it.each([
    [CLONE_MIN_BYTES_SYNCED, 1],
    [CLONE_MIN_BYTES_SYNCED - 1, 0],
  ])("rewrites tags in a file of %i bytes with %i clones", async (size, count) => {
    const data = BIG.subarray(0, size);
    const src = await file("a.flac", data);
    const handle = await open(src, "r");
    const plan = {
      size,
      segments: [
        { kind: "bytes" as const, data: Buffer.from("NEW!") },
        { kind: "copy" as const, start: 4, end: size },
      ],
    };
    await rewriteFile(src, fileSource(handle, size), await fingerprintFile(src), plan, async () => {});
    await handle.close();
    expect(clones()).toHaveLength(count);
    expect(await sameData(src, Buffer.concat([Buffer.from("NEW!"), data.subarray(4)]))).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["a.flac", "out"]);
  });

  const failWith = (program: string, make: (temp: string) => Error | null) => (file: string, args: string[]) =>
    file === program ? make(args.at(-1)!) : undefined;
  it.each<[string, (src: string) => typeof spawned.instead]>([
    ["cp fails halfway", () => failWith("/bin/cp", (t) => (writeFileSync(t, "PART"), new Error("No space left on device")))],
    ["cp is missing", () => failWith("/bin/cp", () => new Error("spawn /bin/cp ENOENT"))],
    ["cp reports success without a file", () => failWith("/bin/cp", () => null)],
    ["cp reports success with a short file", () => failWith("/bin/cp", (t) => (writeFileSync(t, "PART"), null))],
    ["the result is the original itself", (src) => failWith("/bin/cp", (t) => (linkSync(src, t), null))],
    ["the attributes cannot be taken off", () => failWith("/usr/bin/xattr", () => new Error("xattr failed"))],
    ["the flags cannot be taken off", () => failWith("/usr/bin/chflags", () => new Error("chflags failed"))],
  ])("copies the plain way when %s", async (_what, instead) => {
    const src = await file("a.mkv");
    spawned.instead = instead(src);
    const copy = path.join(out, "b.mkv");
    await safeCopy(src, copy, false);
    expect(clones()).toHaveLength(1);
    expect(await sameData(copy)).toBe(true);
    expect(statSync(copy).ino).not.toBe(statSync(src).ino);
    expect(statSync(copy).nlink).toBe(1);
    expect(await readdir(out)).toEqual(["b.mkv"]);
    expect(await sameData(src)).toBe(true);
  });

  it("gives a clone exactly what a plain copy has", async () => {
    const src = await file("a.mkv");
    const tool = (name: string, ...args: string[]) => execFileSync(name, args).toString();
    tool("/usr/bin/xattr", "-w", "com.apple.quarantine", "0083;5f000000;Safari;", src);
    tool("/usr/bin/xattr", "-w", "com.apple.metadata:_kMDItemUserTags", "Red", src);
    tool("/usr/bin/xattr", "-w", "com.apple.ResourceFork", "fork", src);
    tool("/usr/bin/xattr", "-w", "com.example.note", "note", src);
    tool("/bin/chmod", "640", src);
    tool("/bin/chmod", "+a", "everyone deny delete", src);
    tool("/usr/bin/chflags", "hidden", src);
    const state = (p: string) => ({
      attributes: tool("/usr/bin/xattr", p).split("\n").filter((n) => n && n !== "com.apple.provenance"),
      acl: tool("/bin/ls", "-le", p).trim().split("\n").slice(1),
      stat: tool("/usr/bin/stat", "-f", "%Sp %u %g %Sf %l %z %m", p),
    });
    expect(state(src)).toMatchObject({ attributes: expect.arrayContaining(["com.apple.quarantine"]), acl: [expect.any(String)] });

    await safeCopy(src, path.join(out, "clone.mkv"), false);
    spawned.instead = () => new Error("no clone");
    await safeCopy(src, path.join(out, "plain.mkv"), false);
    expect(state(path.join(out, "clone.mkv"))).toEqual(state(path.join(out, "plain.mkv")));
    expect(state(path.join(out, "clone.mkv"))).toMatchObject({ attributes: [], acl: [] });
    // The original keeps everything.
    expect(state(src).attributes).toHaveLength(4);
    execFileSync("/bin/chmod", ["-N", src]);
  });

  it.each(["two\nlines.mkv", "Amélie – 東京 🎬.mkv", "Ame\u0301lie.mkv", "-c.mkv", "a 'b' \"c\" $HOME;*.mkv", `${"x".repeat(251)}.mkv`])(
    "takes the name %j",
    async (name) => {
      const src = await file(name);
      await safeCopy(src, path.join(out, name), false);
      expect(clones()).toHaveLength(1);
      expect(await sameData(path.join(out, name))).toBe(true);
      expect(await readdir(out)).toHaveLength(1);
    },
  );

  it("copies a read-only file the plain way", async () => {
    const src = await file("a.mkv");
    execFileSync("/bin/chmod", ["444", src]);
    await safeCopy(src, path.join(out, "b.mkv"), false);
    expect(spawned.calls).toEqual([]);
    expect(statSync(path.join(out, "b.mkv")).mode & 0o777).toBe(0o444);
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
    process.chdir(dir);
    try {
      await safeCopy("-link.mkv", "-n.mkv", false);
    } finally {
      process.chdir(cwd);
    }
    expect(clones()).toHaveLength(1);
    expect(lstatSync(path.join(dir, "-n.mkv")).isFile()).toBe(true);
    expect(await sameData(path.join(dir, "-n.mkv"))).toBe(true);
  });
});
