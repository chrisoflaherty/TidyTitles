/**
 * Moves, copies, and hard links across volumes, and failures halfway
 * through a copy. CI machines have one volume, so the filesystem calls are
 * wrapped: a test can make `rename` or `link` fail with EXDEV (what the OS
 * reports across volumes), or make a copy fail after writing part of the
 * file. A second block uses two real volumes when the machine has them.
 */

import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A simulated failure of the next matching call (`only`: just for that path). */
type Fault = { op: "rename" | "lstat" | "link" | "copyFile" | "unlink"; code: string; partial?: boolean; only?: string; before?: () => Promise<void> };
const faults: { current: Fault[] } = { current: [] };

// Interrupt a real copy after its first write, or just before a native copy returns.
let duringCopy: ((temp: string) => Promise<void>) | undefined;
let afterCopyClose: ((temp: string) => Promise<void>) | undefined;

const linkless = {
  code: undefined as string | undefined,
  afterOpen: undefined as ((p: string) => Promise<void>) | undefined,
  afterClose: undefined as ((p: string) => Promise<void>) | undefined,
};

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const take = (op: string, p?: string) => {
    const i = faults.current.findIndex((f) => f.op === op && (f.only === undefined || f.only === p));
    if (i < 0) return undefined;
    return faults.current.splice(i, 1)[0];
  };
  return {
    ...actual,
    lstat: async (p: string, options?: { bigint: true }) => {
      const f = take("lstat", p);
      if (f) throw errno(f.code);
      return actual.lstat(p, options);
    },
    rename: async (from: string, to: string) => {
      const f = take("rename");
      if (f) throw errno(f.code);
      return actual.rename(from, to);
    },
    link: async (from: string, to: string) => {
      const f = take("link");
      await f?.before?.();
      if (f) throw errno(f.code);
      if (linkless.code) throw errno(linkless.code);
      return actual.link(from, to);
    },
    open: async (p: string, flags?: string, mode?: number) => {
      const handle = await actual.open(p, flags, mode);
      if (flags === "wx") {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          await afterCopyClose?.(p);
        };
        const f = take("copyFile");
        const write = handle.write.bind(handle);
        handle.write = (async (data: Buffer, offset: number, length: number, position: number) => {
          if (f) {
            if (f.partial) await write(data, offset, 1, position);
            throw errno(f.code);
          }
          const result = await write(data, offset, length, position);
          const hook = duringCopy;
          duringCopy = undefined;
          await hook?.(p);
          return result;
        }) as typeof handle.write;
      }
      if (flags === "ax") {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          await linkless.afterClose?.(p);
        };
        await linkless.afterOpen?.(p);
      }
      return handle;
    },
    copyFile: async (from: string, to: string, mode?: number) => {
      const f = take("copyFile");
      if (f) {
        // Write part of the file first, as a full disk would.
        if (f.partial) await actual.writeFile(to, "PART");
        throw errno(f.code);
      }
      await actual.copyFile(from, to, mode);
      const hook = duringCopy;
      duringCopy = undefined;
      await hook?.(to);
    },
    unlink: async (p: string) => {
      const f = take("unlink", p);
      await f?.before?.();
      if (f) throw errno(f.code);
      return actual.unlink(p);
    },
  };
});

const { ConfigService, createDefaultSettings } = await import("../src/config");
const { FileRenamer } = await import("../src/renamer");
const { createRenameOperation } = await import("../src/models");
const { createSession, undoLastRename } = await import("../src/session");
const { FakeMovieProvider, FakeMusicParser, matrix, touch } = await import("./fakes");

let dir: string;
let media: string;

beforeEach(async () => {
  faults.current = [];
  duringCopy = undefined;
  afterCopyClose = undefined;
  linkless.code = undefined;
  linkless.afterOpen = undefined;
  linkless.afterClose = undefined;
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-xvol-"));
  media = path.join(dir, "media");
  await mkdir(media);
});

afterEach(async () => {
  faults.current = [];
  await rm(dir, { recursive: true, force: true });
});

function op(source: string, destination: string) {
  return createRenameOperation({
    source,
    destination,
    mediaFile: { path: source, parsedInfo: { title: "x", mediaType: "movie", rawFilename: path.basename(source) } },
  });
}

const names = async (d: string) => (await readdir(d)).sort();

describe("move across volumes (EXDEV)", () => {
  it.each(["EXDEV", "ENOTSUP"])("refuses a replacement source before the %s copy fallback", async (code) => {
    const src = await touch(media, "a.mkv", "original");
    const dest = path.join(dir, "b.mkv");
    faults.current = [{ op: "link", code, before: async () => {
      await touch(media, "a.mkv", "unexpected replacement");
    } }];
    const [result] = await new FileRenamer().execute([op(src, dest)]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("unexpected replacement");
    expect(await names(dir)).toEqual(["media"]);
  });

  it("reports an inaccessible undo destination as a failure and preserves history", async () => {
    const src = await touch(media, "a.mkv", "original");
    const dest = path.join(dir, "b.mkv");
    const config = new ConfigService({ configDir: path.join(dir, "config"), env: {} });
    const s = await createSession(config, { requireApiKeys: false, cache: false });
    await s.saveHistory(await s.execute([op(src, dest)]));
    faults.current = [{ op: "lstat", code: "EACCES", only: dest }];
    expect(await undoLastRename(config)).toMatchObject({ failed: 1, missing: 0 });
    expect(await config.loadHistory()).toHaveLength(1);
    expect(await readFile(dest, "utf8")).toBe("original");
  });

  it("copies, keeps the modification time, then deletes the original", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const mtime = statSync(src).mtimeMs;
    faults.current = [{ op: "link", code: "EXDEV" }];
    const ops = [op(src, path.join(dir, "out", "b.mkv"))];
    await new FileRenamer().execute(ops);
    expect(ops[0]!.status).toBe("completed");
    expect(await readFile(path.join(dir, "out", "b.mkv"), "utf8")).toBe("DATA");
    expect(Math.abs(statSync(path.join(dir, "out", "b.mkv")).mtimeMs - mtime)).toBeLessThan(2_000);
    expect(await names(media)).toEqual([]);
    expect(await names(path.join(dir, "out"))).toEqual(["b.mkv"]);
  });

  it("leaves no partial file under the final name when the copy fails halfway", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [
      { op: "link", code: "EXDEV" },
      { op: "copyFile", code: "ENOSPC", partial: true },
    ];
    const ops = [op(src, path.join(dir, "out", "b.mkv"))];
    await new FileRenamer().execute(ops);
    expect(ops[0]!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await names(path.join(dir, "out"))).toEqual([]);
  });

  it("does not leave the file in two places when the original cannot be deleted", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [
      { op: "link", code: "EXDEV" },
      { op: "unlink", code: "EACCES", only: src },
    ];
    const ops = [op(src, path.join(dir, "out", "b.mkv"))];
    await new FileRenamer().execute(ops);
    expect(ops[0]!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await names(path.join(dir, "out"))).toEqual([]);
  });

  it("preserves a concurrent replacement during rollback", async () => {
    const src = await touch(media, "a.mkv", "original");
    const dest = path.join(dir, "b.mkv");
    const replacement = await touch(dir, "other", "unrelated");
    const { rename } = await import("node:fs/promises");
    faults.current = [
      { op: "link", code: "EXDEV" },
      { op: "unlink", code: "EACCES", only: src, before: () => rename(replacement, dest) },
    ];
    const [result] = await new FileRenamer().execute([op(src, dest)]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("original");
    expect(await readFile(dest, "utf8")).toBe("unrelated");
  });

  it("never replaces a file that appeared at the destination after the up-front check", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = await touch(media, "b.mkv", "OTHER");
    // Called directly, past FileRenamer's existence check: the final step itself refuses.
    const { moveAcrossVolumes } = await import("../src/transfer");
    await expect(moveAcrossVolumes(src, dest, false)).rejects.toThrow(/already exists/);
    expect(await readFile(dest, "utf8")).toBe("OTHER");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await names(media)).toEqual(["a.mkv", "b.mkv"]);
  });
});

describe("volumes without hard links", () => {
  beforeEach(() => {
    linkless.code = "ENOTSUP";
  });

  it("renames and undoes a file and its subtitle", async () => {
    const src = await touch(media, "a.mkv", "MOVIE");
    const srt = await touch(media, "a.en.srt", "SUBS");
    const o = op(src, path.join(dir, "out", "b.mkv"));
    o.associatedFiles = [{ source: srt, destination: path.join(dir, "out", "b.en.srt"), fileType: "subtitle" }];
    const config = new ConfigService({ configDir: path.join(dir, "config"), cacheDir: path.join(dir, "cache"), env: {} });
    const s = await createSession(config, { requireApiKeys: false, cache: false });
    await s.saveHistory(await s.execute([o]));
    expect(o.status).toBe("completed");
    expect(o.errorMessage).toBeUndefined();
    expect(await names(path.join(dir, "out"))).toEqual(["b.en.srt", "b.mkv"]);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1, kept: 0, failed: 0 });
    expect(await readFile(src, "utf8")).toBe("MOVIE");
    expect(await readFile(srt, "utf8")).toBe("SUBS");
    expect(await names(path.join(dir, "out"))).toEqual([]);
  });

  it("changes only the letter case without copying on a case-insensitive volume", async () => {
    const src = await touch(media, "abc.mkv", "DATA");
    const dest = path.join(media, "ABC.mkv");
    const aliases = existsSync(dest);
    const opened = vi.fn(async () => {});
    linkless.afterOpen = opened;
    await new FileRenamer().rename(src, dest);
    expect(await names(media)).toEqual(["ABC.mkv"]);
    expect(await readFile(dest, "utf8")).toBe("DATA");
    if (aliases) expect(opened).not.toHaveBeenCalled();
  });

  it("keeps the original name and contents if the disk is full during a case change", async (ctx) => {
    const src = await touch(media, "abc.mkv", "DATA");
    const dest = path.join(media, "ABC.mkv");
    if (!existsSync(dest)) return ctx.skip();
    faults.current = [{ op: "rename", code: "ENOSPC" }];
    const [result] = await new FileRenamer().execute([op(src, dest)]);
    expect(result!.status).toBe("failed");
    expect(result!.errorMessage).toContain("ENOSPC");
    expect(await names(media)).toEqual(["abc.mkv"]);
    expect(await readFile(src, "utf8")).toBe("DATA");
  });

  it("refuses a name that is already taken, even by an empty file", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = await touch(media, "b.mkv", "");
    const { moveFile } = await import("../src/transfer");
    await expect(moveFile(src, dest)).rejects.toThrow(/already exists/);
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(dest, "utf8")).toBe("");
  });

  it("recognizes the answer Windows gives on FAT and exFAT (EISDIR)", async () => {
    linkless.code = "EISDIR";
    const src = await touch(media, "a.mkv", "DATA");
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("completed");
    expect(await names(media)).toEqual(["b.mkv"]);
    const linked = op(path.join(media, "b.mkv"), path.join(media, "c.mkv"));
    await new FileRenamer({ transferMode: "hardlink" }).execute([linked]);
    expect(linked).toMatchObject({ status: "skipped", errorMessage: expect.stringMatching(/support hard links/) });
  });

  it("gives a name to one of 20 files that want it and keeps the other 19", async () => {
    const { moveFile } = await import("../src/transfer");
    const sources = await Promise.all(Array.from({ length: 20 }, (_, i) => touch(media, `s${i}.mkv`, `file ${i}`)));
    const results = await Promise.allSettled(sources.map((s) => moveFile(s, path.join(media, "win.mkv"))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const contents = await Promise.all((await names(media)).map((n) => readFile(path.join(media, n), "utf8")));
    expect(contents.sort()).toEqual(sources.map((_, i) => `file ${i}`).sort());
  });

  it.each(["move", "copy", "cross-volume"])("keeps a replacement at the final name during %s", async (mode) => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = path.join(media, "b.mkv");
    const other = await touch(dir, "other", "LATE");
    linkless.afterClose = (p) => rename(other, p);
    const { moveFile, moveAcrossVolumes, safeCopy } = await import("../src/transfer");
    const transfer = mode === "move" ? moveFile : mode === "copy" ? safeCopy : moveAcrossVolumes;
    await expect(transfer(src, dest, false)).rejects.toThrow(/changed/);
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(dest, "utf8")).toBe("LATE");
    expect(await names(media)).toEqual(["a.mkv", "b.mkv"]);
  });

  it("does not overwrite bytes another writer puts in the newly opened file", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = path.join(media, "b.mkv");
    linkless.afterOpen = (p) => writeFile(p, "THEIRS");
    const { moveFile } = await import("../src/transfer");
    await expect(moveFile(src, dest)).rejects.toThrow(/changed/);
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(dest, "utf8")).toBe("THEIRS");
  });

  it("keeps the source on a same-size edit to the output, even with the same inode", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = path.join(media, "b.mkv");
    linkless.afterClose = (p) => writeFile(p, "EDIT");
    const { moveFile } = await import("../src/transfer");
    await expect(moveFile(src, dest)).rejects.toThrow(/changed/);
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(dest, "utf8")).toBe("EDIT");
  });

  it("uses the final timestamp if the volume rounds it on close", async () => {
    const { utimes } = await import("node:fs/promises");
    const src = await touch(media, "a.mkv", "DATA");
    const dest = path.join(media, "b.mkv");
    linkless.afterClose = (p) => utimes(p, 1_700_000_000, 1_700_000_000);
    const { moveFile } = await import("../src/transfer");
    await moveFile(src, dest);
    expect(await names(media)).toEqual(["b.mkv"]);
    expect(await readFile(dest, "utf8")).toBe("DATA");
  });

  it("keeps a changed source after copying", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    linkless.afterClose = () => writeFile(src, "CHANGED");
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("CHANGED");
  });

  it("publishes copies and moves from another volume", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const [copied] = await new FileRenamer({ transferMode: "copy" }).execute([op(src, path.join(media, "b.mkv"))]);
    expect(copied!.status).toBe("completed");
    const { moveAcrossVolumes } = await import("../src/transfer");
    await moveAcrossVolumes(src, path.join(media, "c.mkv"), false);
    expect(await names(media)).toEqual(["b.mkv", "c.mkv"]);
    expect(await readFile(path.join(media, "c.mkv"), "utf8")).toBe("DATA");
  });
});

describe("copy failures", () => {
  it.skipIf(process.platform === "win32")("keeps a same-size edit made on close out of the destination", async () => {
    const src = await touch(media, "a.mkv", "FILE");
    const dest = await touch(media, "b.mkv", "previous");
    let edited = "";
    afterCopyClose = async (temp) => {
      edited = temp;
      await writeFile(temp, "LATE");
      await utimes(temp, 100, 100);
    };
    const { safeCopy } = await import("../src/transfer");
    await expect(safeCopy(src, dest, true)).rejects.toThrow(/changed/i);
    expect(await readFile(dest, "utf8")).toBe("previous");
    expect(await readFile(edited, "utf8")).toBe("LATE");
  });

  it.each(["copy", "move"] as const)("rejects a shrinking source before publishing a %s, then continues the batch", async (mode) => {
    const src = path.join(media, "a.mkv");
    await writeFile(src, Buffer.alloc(3 * 1024 * 1024, 97));
    const dest = await touch(dir, "b.mkv", "previous");
    const next = await touch(media, "next.mkv", "next");
    const other = path.join(dir, "other.mkv");
    if (mode === "move") faults.current = [{ op: "rename", code: "EXDEV" }];
    duringCopy = () => truncate(src, 3);
    const ops = [op(src, dest), op(next, other)];
    await new FileRenamer({ transferMode: mode, overwrite: true }).execute(ops);
    expect(ops[0]!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("aaa");
    expect(statSync(dest).size).toBe(8);
    expect(await readFile(dest, "utf8")).toBe("previous");
    expect(ops[1]!.status).toBe("completed");
    expect(await readFile(other, "utf8")).toBe("next");
    expect(await names(dir)).toEqual(["b.mkv", "media", "other.mkv"]);
  });

  it("rejects a growing source and keeps a competing destination", async () => {
    const src = await touch(media, "a.mkv", "FILE");
    const dest = path.join(media, "b.mkv");
    duringCopy = async () => {
      await writeFile(src, "FILE is growing");
      await writeFile(dest, "late");
    };
    const { safeCopy } = await import("../src/transfer");
    await expect(safeCopy(src, dest, false)).rejects.toThrow(/changed/i);
    expect(await readFile(src, "utf8")).toBe("FILE is growing");
    expect(await readFile(dest, "utf8")).toBe("late");
    expect(await names(media)).toEqual(["a.mkv", "b.mkv"]);
  });

  it("abandons a tag rewrite if the original shrinks while staging", async () => {
    const { applyTagChanges } = await import("../src/tags/index");
    const src = path.join(media, "song.mp3");
    const tag = await readFile(path.join(import.meta.dirname, "fixtures/audio/tagged.mp3"));
    await writeFile(src, Buffer.concat([tag, Buffer.alloc(2 * 1024 * 1024)]));
    duringCopy = () => truncate(src, tag.length);
    await expect(applyTagChanges(src, () => ({ title: { kind: "value", values: { title: "New" } } })))
      .rejects.toMatchObject({ reason: "changed_during_write" });
    expect(await readFile(src)).toEqual(tag);
    expect(await names(media)).toEqual(["song.mp3"]);
  });

  it("does not publish a stale copy after the source path is replaced", async () => {
    const src = await touch(media, "a.mkv", "FILE");
    const other = await touch(media, "other.mkv", "LATE");
    const dest = path.join(media, "b.mkv");
    duringCopy = () => rename(other, src);
    const { safeCopy } = await import("../src/transfer");
    await expect(safeCopy(src, dest, false)).rejects.toThrow(/changed/i);
    expect(await readFile(src, "utf8")).toBe("LATE");
    expect(await names(media)).toEqual(["a.mkv"]);
  });

  it("leaves no partial file under the final name, and the original in place", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [{ op: "copyFile", code: "ENOSPC", partial: true }];
    const ops = [op(src, path.join(media, "b.mkv"))];
    await new FileRenamer({ transferMode: "copy" }).execute(ops);
    expect(ops[0]).toMatchObject({ status: "failed" });
    expect(ops[0]!.errorMessage).toMatch(/ENOSPC/);
    expect(await names(media)).toEqual(["a.mkv"]);
    expect(await readFile(src, "utf8")).toBe("DATA");
  });

  it("refuses a late arrival even on filesystems without links", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const dest = path.join(media, "b.mkv");
    faults.current = [{ op: "link", code: "EPERM", before: async () => { await touch(media, "b.mkv", "late"); } }];
    const [result] = await new FileRenamer({ transferMode: "copy" }).execute([op(src, dest)]);
    expect(result!.status).toBe("failed");
    expect(await readFile(dest, "utf8")).toBe("late");
    expect(await names(media)).toEqual(["a.mkv", "b.mkv"]);
  });

  it("falls back to exclusive copying on filesystems without hard links", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [{ op: "link", code: "EPERM" }];
    const ops = [op(src, path.join(media, "b.mkv"))];
    await new FileRenamer({ transferMode: "copy" }).execute(ops);
    expect(ops[0]!.status).toBe("completed");
    expect(await names(media)).toEqual(["a.mkv", "b.mkv"]);
  });
});

describe("hard links that cannot be made", () => {
  it("skips a link across volumes with a typed reason and creates nothing (no copy fallback)", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const srt = await touch(media, "a.en.srt", "SUBS");
    faults.current = [{ op: "link", code: "EXDEV" }];
    const o = op(src, path.join(media, "b.mkv"));
    o.associatedFiles = [{ source: srt, destination: path.join(media, "b.en.srt"), fileType: "subtitle" }];
    const ops = [o];
    const config = new ConfigService({ configDir: path.join(dir, "config"), cacheDir: path.join(dir, "cache"), env: {} });
    const settings = createDefaultSettings();
    settings.output.transferMode = "hardlink";
    await config.save(settings);
    const session = await createSession(config, { requireApiKeys: false, cache: false });
    await session.execute(ops);
    expect(ops[0]).toMatchObject({ status: "skipped", skipReason: "cross_device_link" });
    expect(await names(media)).toEqual(["a.en.srt", "a.mkv"]);
    expect(await session.saveHistory(ops)).toBe(0);
  });

  it("skips a volume without hard links with its own reason", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [{ op: "link", code: "EPERM" }];
    const ops = [op(src, path.join(media, "b.mkv"))];
    const renamer = new FileRenamer({ transferMode: "hardlink" });
    await renamer.execute(ops);
    expect(ops[0]).toMatchObject({ status: "skipped" });
    const { RenameService } = await import("../src/renameService");
    const service = new RenameService({ fileRenamer: new FileRenamer({ transferMode: "hardlink" }) });
    faults.current = [{ op: "link", code: "EPERM" }];
    const again = [op(src, path.join(media, "c.mkv"))];
    await service.executeRename(again);
    expect(again[0]).toMatchObject({ status: "skipped", skipReason: "link_unsupported" });
    expect(await names(media)).toEqual(["a.mkv"]);
  });
});

// ---------------------------------------------------------------------------
// Two real volumes: the system temporary folder and this package's folder,
// when they are on different devices (an external drive, a separate /tmp).
// ---------------------------------------------------------------------------

const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");
const twoVolumes = statSync(os.tmpdir()).dev !== statSync(PACKAGE_DIR).dev;

describe.skipIf(!twoVolumes)("two real volumes (skipped: the temporary folder and the package are on one volume)", () => {
  let other: string;
  beforeEach(async () => {
    other = await mkdtemp(path.join(PACKAGE_DIR, ".xvol-test-"));
  });
  afterEach(async () => {
    await rm(other, { recursive: true, force: true });
  });

  async function sessionFor(mode: "move" | "copy" | "hardlink", outputDir: string) {
    const config = new ConfigService({ configDir: path.join(dir, "config"), cacheDir: path.join(dir, "cache"), env: {} });
    const settings = createDefaultSettings();
    settings.api.tmdbApiKey = "key";
    settings.output.transferMode = mode;
    settings.output.movie = outputDir;
    await config.save(settings);
    return {
      config,
      session: await createSession(config, {
        cache: false,
        musicParser: new FakeMusicParser(),
        providers: { movieProvider: new FakeMovieProvider({ "The Matrix": [matrix] }) },
      }),
    };
  }

  it("moves to another volume and undoes it", async () => {
    const src = await touch(media, "The.Matrix.1999.mkv", "DATA");
    const { config, session } = await sessionFor("move", other);
    const ops = await session.plan([src]);
    await session.execute(ops);
    await session.saveHistory(ops);
    expect(ops[0]!.status).toBe("completed");
    expect(await names(other)).toEqual(["The Matrix (1999).mkv"]);
    expect(await names(media)).toEqual([]);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1, kept: 0, failed: 0 });
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await names(other)).toEqual([]);
  });

  it("copies to another volume and undoes it", async () => {
    const src = await touch(media, "The.Matrix.1999.mkv", "DATA");
    const { config, session } = await sessionFor("copy", other);
    const ops = await session.plan([src]);
    await session.execute(ops);
    await session.saveHistory(ops);
    expect(await names(other)).toEqual(["The Matrix (1999).mkv"]);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1 });
    expect(await names(other)).toEqual([]);
    expect(await readFile(src, "utf8")).toBe("DATA");
  });

  it("marks hard links to another volume at planning time", async () => {
    const src = await touch(media, "The.Matrix.1999.mkv", "DATA");
    const { session } = await sessionFor("hardlink", other);
    const ops = await session.plan([src]);
    expect(ops[0]).toMatchObject({ status: "skipped", skipReason: "cross_device_link" });
    await session.execute(ops);
    expect(await names(other)).toEqual([]);
  });
});
