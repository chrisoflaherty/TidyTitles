/**
 * Moves, copies, and hard links across volumes, and failures halfway
 * through a copy. CI machines have one volume, so the filesystem calls are
 * wrapped: a test can make `rename` or `link` fail with EXDEV (what the OS
 * reports across volumes), or make a copy fail after writing part of the
 * file. A second block uses two real volumes when the machine has them.
 */

import { lstatSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A simulated failure of the next matching call (`only`: just for that path). */
type Fault = { op: "rename" | "renameSync" | "lstat" | "link" | "copyFile" | "unlink"; code: string; partial?: boolean; only?: string; before?: () => Promise<void> };
const faults: { current: Fault[] } = { current: [] };

/** A volume without hard links: every link fails, and every copy of a file's contents is counted. */
const linkless = vi.hoisted(() => ({
  on: false,
  /** What the volume says when asked for a link. */
  code: "ENOTSUP",
  copies: 0,
  /** Inode reported for a path or, without one, for an open file (default: the real one). */
  ino: undefined as ((real: bigint, p?: string) => bigint) | undefined,
  /** Runs once, right after the next exclusively created file (the claim on the new name) is closed. */
  afterClaim: undefined as ((claimed: string) => Promise<void>) | undefined,
}));

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      linkless.copies += 1;
      return actual.createReadStream(...args);
    },
    lstatSync: (p: string, options?: { bigint: true }) => {
      const s = actual.lstatSync(p, options);
      if (linkless.ino && typeof s?.ino === "bigint") s.ino = linkless.ino(s.ino, p);
      return s;
    },
    renameSync: (from: string, to: string) => {
      const i = faults.current.findIndex((f) => f.op === "renameSync");
      if (i >= 0) throw errno(faults.current.splice(i, 1)[0]!.code);
      actual.renameSync(from, to);
    },
  };
});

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
      if (linkless.on) throw errno(linkless.code);
      return actual.link(from, to);
    },
    open: async (p: string, flags?: string, mode?: number) => {
      const handle = await actual.open(p, flags, mode);
      const fstat = handle.stat.bind(handle);
      if (linkless.ino) {
        handle.stat = (async (options: { bigint: true }) => {
          const s = await fstat(options);
          s.ino = linkless.ino!(s.ino);
          return s;
        }) as typeof handle.stat;
      }
      const hook = flags === "wx" ? linkless.afterClaim : undefined;
      if (hook) {
        linkless.afterClaim = undefined;
        // Once closed: Windows does not let anyone replace an open file.
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          await hook(p);
        };
      }
      return handle;
    },
    copyFile: async (from: string, to: string, mode?: number) => {
      linkless.copies += 1;
      const f = take("copyFile");
      if (f) {
        // Write part of the file first, as a full disk would.
        if (f.partial) await actual.writeFile(to, "PART");
        throw errno(f.code);
      }
      return actual.copyFile(from, to, mode);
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
  Object.assign(linkless, { on: false, code: "ENOTSUP", copies: 0, ino: undefined, afterClaim: undefined });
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
    linkless.on = true;
  });

  it("renames and undoes a file and its subtitle without copying either", async () => {
    const src = await touch(media, "a.mkv", "MOVIE");
    const srt = await touch(media, "a.en.srt", "SUBS");
    const inode = lstatSync(src).ino;
    const o = op(src, path.join(dir, "out", "b.mkv"));
    o.associatedFiles = [{ source: srt, destination: path.join(dir, "out", "b.en.srt"), fileType: "subtitle" }];
    const config = new ConfigService({ configDir: path.join(dir, "config"), cacheDir: path.join(dir, "cache"), env: {} });
    const s = await createSession(config, { requireApiKeys: false, cache: false });
    await s.saveHistory(await s.execute([o]));
    expect(o.status).toBe("completed");
    expect(o.errorMessage).toBeUndefined();
    expect(await names(path.join(dir, "out"))).toEqual(["b.en.srt", "b.mkv"]);
    expect(lstatSync(path.join(dir, "out", "b.mkv")).ino).toBe(inode);
    expect(await undoLastRename(config)).toMatchObject({ undone: 1, kept: 0, failed: 0 });
    expect(await readFile(src, "utf8")).toBe("MOVIE");
    expect(await readFile(srt, "utf8")).toBe("SUBS");
    expect(lstatSync(src).ino).toBe(inode);
    expect(await names(path.join(dir, "out"))).toEqual([]);
    expect(linkless.copies).toBe(0);
  });

  it("changes only the letter case without copying", async () => {
    const src = await touch(media, "abc.mkv", "DATA");
    await new FileRenamer().rename(src, path.join(media, "ABC.mkv"));
    expect(await names(media)).toEqual(["ABC.mkv"]);
    expect(await readFile(path.join(media, "ABC.mkv"), "utf8")).toBe("DATA");
    expect(linkless.copies).toBe(0);
  });

  it("refuses a name that is already taken, even by an empty file such as one left by a crash", async () => {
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
    expect(linkless.copies).toBe(0);
    const linked = op(path.join(media, "b.mkv"), path.join(media, "c.mkv"));
    await new FileRenamer({ transferMode: "hardlink" }).execute([linked]);
    expect(linked).toMatchObject({ status: "skipped", errorMessage: expect.stringMatching(/support hard links/) });
  });

  it("works on a volume that reports inode 0 for every file, and still refuses a changed claim", async () => {
    linkless.ino = () => 0n;
    const src = await touch(media, "a.mkv", "DATA");
    const renamer = new FileRenamer();
    const [result] = await renamer.execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("completed");
    await renamer.undo([result!]);
    expect(await names(media)).toEqual(["a.mkv"]);
    linkless.afterClaim = async (claimed) => void (await touch(media, path.basename(claimed), "THEIRS"));
    const [refused] = await renamer.execute([op(src, path.join(media, "b.mkv"))]);
    expect(refused!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(path.join(media, "b.mkv"), "utf8")).toBe("THEIRS");
  });

  it("leaves the original alone when it cannot recognize its own claim", async () => {
    let n = 1n;
    linkless.ino = (real, p) => (p?.endsWith("b.mkv") ? n++ : real); // never the same number twice
    const src = await touch(media, "a.mkv", "DATA");
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(path.join(media, "b.mkv"), "utf8")).toBe("");
  });

  it("gives a name to one of 20 files that want it and keeps the other 19", async () => {
    const { moveFile } = await import("../src/transfer");
    const sources = await Promise.all(Array.from({ length: 20 }, (_, i) => touch(media, `s${i}.mkv`, `file ${i}`)));
    const results = await Promise.allSettled(sources.map((s) => moveFile(s, path.join(media, "win.mkv"))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const contents = await Promise.all((await names(media)).map((n) => readFile(path.join(media, n), "utf8")));
    expect(contents.sort()).toEqual(sources.map((_, i) => `file ${i}`).sort());
  });

  it("keeps a file another program puts in place of the claim", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const other = await touch(media, "other", "THEIRS");
    const { rename } = await import("node:fs/promises");
    linkless.afterClaim = (claimed) => rename(other, claimed);
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(path.join(media, "b.mkv"), "utf8")).toBe("THEIRS");
  });

  it("keeps what another program writes into the claim", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    linkless.afterClaim = async (claimed) => void (await touch(media, path.basename(claimed), "THEIRS"));
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(await readFile(path.join(media, "b.mkv"), "utf8")).toBe("THEIRS");
  });

  it("does not move a source that changed after the claim, and removes the claim", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    linkless.afterClaim = async () => void (await touch(media, "a.mkv", "CHANGED"));
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(await names(media)).toEqual(["a.mkv"]);
    expect(await readFile(src, "utf8")).toBe("CHANGED");
  });

  it("removes the claim and keeps the original when the rename fails", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [{ op: "renameSync", code: "EACCES" }];
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("failed");
    expect(result!.errorMessage).toMatch(/EACCES/);
    expect(await names(media)).toEqual(["a.mkv"]);
    expect(await readFile(src, "utf8")).toBe("DATA");
    expect(linkless.copies).toBe(0);
  });

  it.each(["EXDEV", "ENOTSUP", "EEXIST"])("copies when the volume cannot do the rename (%s)", async (code) => {
    const src = await touch(media, "a.mkv", "DATA");
    faults.current = [{ op: "renameSync", code }];
    const [result] = await new FileRenamer().execute([op(src, path.join(media, "b.mkv"))]);
    expect(result!.status).toBe("completed");
    expect(await names(media)).toEqual(["b.mkv"]);
    expect(await readFile(path.join(media, "b.mkv"), "utf8")).toBe("DATA");
    expect(linkless.copies).toBe(1);
  });

  it("writes a copy, and a move from another volume, only once", async () => {
    const src = await touch(media, "a.mkv", "DATA");
    const [copied] = await new FileRenamer({ transferMode: "copy" }).execute([op(src, path.join(media, "b.mkv"))]);
    expect(copied!.status).toBe("completed");
    expect(linkless.copies).toBe(1);
    const { moveAcrossVolumes } = await import("../src/transfer");
    await moveAcrossVolumes(src, path.join(media, "c.mkv"), false);
    expect(linkless.copies).toBe(2);
    expect(await names(media)).toEqual(["b.mkv", "c.mkv"]);
    expect(await readFile(path.join(media, "c.mkv"), "utf8")).toBe("DATA");
  });
});

describe("copy failures", () => {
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
