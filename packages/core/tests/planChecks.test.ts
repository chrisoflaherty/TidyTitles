/** Planning never blocks on the disk, can be canceled while a share hangs, and plans as the disk says. */

import { access, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictStrategy } from "../src/conflictResolution";
import { PlanCorrector } from "../src/matchCorrection";
import { nameSeemsTaken, seemsCaseOnlyRename, seemsToBeFile } from "../src/planChecks";
import { isCaseOnlyRename } from "../src/renamer";
import { RenameService } from "../src/renameService";
import { FakeMovieProvider, matrix, touch } from "./fakes";

/** While `prefix` is set, async questions about paths below it wait for `release`. */
const share = vi.hoisted(() => {
  const waiting: Array<() => void> = [];
  return {
    prefix: undefined as string | undefined,
    waiting,
    release() {
      this.prefix = undefined;
      for (const go of waiting.splice(0)) go();
    },
    hangs(p: unknown): boolean {
      return this.prefix !== undefined && String(p).startsWith(this.prefix);
    },
  };
});

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const slow = (call: (...args: unknown[]) => void) =>
    vi.fn((...args: unknown[]) => {
      if (share.hangs(args[0])) share.waiting.push(() => call(...args));
      else call(...args);
    });
  return {
    ...fs,
    access: slow(fs.access as (...args: unknown[]) => void),
    stat: slow(fs.stat as (...args: unknown[]) => void),
    existsSync: vi.fn(fs.existsSync),
    statSync: vi.fn(fs.statSync),
    lstatSync: vi.fn(fs.lstatSync),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const slow = <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    vi.fn(async (...args: A): Promise<R> => {
      if (share.hangs(args[0])) await new Promise<void>((resolve) => share.waiting.push(resolve));
      return call(...args);
    });
  return {
    ...fs,
    stat: slow(fs.stat as (...args: unknown[]) => Promise<unknown>),
    readdir: slow(fs.readdir as (...args: unknown[]) => Promise<unknown>),
  };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-plan-"));
});
afterEach(async () => {
  share.release();
  await rm(dir, { recursive: true, force: true });
});

const service = (conflictStrategy: ConflictStrategy = "auto_version") =>
  new RenameService({ movieProvider: new FakeMovieProvider({ "The Matrix": [matrix] }), conflictStrategy });

/** `count` copies of one movie, each with a subtitle. */
async function copies(count: number): Promise<string[]> {
  const files = Array.from({ length: count }, (_, i) => path.join(dir, `The.Matrix.1999.x${i}.mkv`));
  for (const file of files) {
    await writeFile(file, "x");
    await writeFile(file.replace(/mkv$/, "srt"), "x");
  }
  return files;
}

/** Let every callback that can run do so. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("planning questions", () => {
  it("answer as the blocking checks do", async () => {
    await touch(dir, "Movie.mkv");
    await mkdir(path.join(dir, "Folder"));
    if (process.platform !== "win32") {
      await symlink("Movie.mkv", path.join(dir, "Link.mkv"));
      await symlink("missing", path.join(dir, "Broken.mkv"));
    }
    const names = ["Movie.mkv", "MOVIE.mkv", "Folder", "Link.mkv", "Broken.mkv", "missing", "Movie.mkv/below", `${"x".repeat(300)}.mkv`, "nul\0byte"];
    for (const p of names.map((name) => path.join(dir, name))) {
      expect(await nameSeemsTaken(p), p).toBe(existsSync(p));
      expect(await seemsCaseOnlyRename(path.join(dir, "Movie.mkv"), p), p).toBe(isCaseOnlyRename(path.join(dir, "Movie.mkv"), p));
      let expected: unknown;
      try {
        expected = statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
      } catch (error) {
        expected = (error as NodeJS.ErrnoException).code;
      }
      expect(await seemsToBeFile(p).catch((error: NodeJS.ErrnoException) => error.code), p).toBe(expected);
    }
  });

  it("use at most two file threads, however many canceled plans still wait for a share", async () => {
    share.prefix = path.join(dir, "share");
    const asked: Array<Promise<unknown>> = [];
    for (let i = 0; i < 5; i++) {
      const abort = new AbortController();
      const question = nameSeemsTaken(path.join(share.prefix, `${i}.mkv`), abort.signal);
      asked.push(expect(question).rejects.toThrow("canceled"));
      await settle();
      abort.abort(new Error("canceled"));
    }
    await Promise.all(asked);
    expect(share.waiting).toHaveLength(2);

    // The next question waits its turn, and is answered once the share is back.
    const next = nameSeemsTaken(dir);
    share.release();
    await expect(next).resolves.toBe(true);
  });
});

describe("generatePreview", () => {
  it.each(["skip", "overwrite", "auto_version"] as const)("never blocks, with conflict strategy %s", async (strategy) => {
    const files = await copies(3);
    await touch(dir, "The Matrix (1999).mkv");
    const svc = service(strategy);
    const parsed = await svc.parseFiles(files);
    await svc.fetchMetadata(parsed);
    const { existsSync, lstatSync, statSync } = await import("node:fs");
    for (const call of [existsSync, lstatSync, statSync]) vi.mocked(call).mockClear();
    const ops = await svc.generatePreview(parsed);
    const corrector = new PlanCorrector(svc, ops);
    await expect(corrector.setName(0, "Typed")).resolves.toMatchObject({ kind: "applied" });
    for (const call of [existsSync, lstatSync, statSync]) expect(call).not.toHaveBeenCalled();
  });

  it("versions around names on disk, asking only about names the listing shows", async () => {
    const files = await copies(20);
    for (const name of ["The Matrix (1999).mkv", "The Matrix (1999) (2).mkv", "The Matrix (1999) (4).srt"]) await touch(dir, name);
    vi.mocked(access).mockClear();
    const ops = await service().processFiles(files);
    const names = ops.map((op) => path.basename(op.destination));
    expect(names.slice(0, 3)).toEqual(["The Matrix (1999) (1).mkv", "The Matrix (1999) (3).mkv", "The Matrix (1999) (4).mkv"]);
    expect(new Set(names).size).toBe(20);
    expect(ops[2]!.associatedFiles.map((a) => path.basename(a.destination))).toEqual(["The Matrix (1999) (4) (1).srt"]);
    // The first file is planned before its folder is listed; after that, only names that are there are asked about.
    const asked = vi.mocked(access).mock.calls.map(([p]) => String(p));
    expect(asked.length).toBeLessThan(45);
    expect(asked.slice(2).filter((p) => !existsSync(p))).toEqual([]);
  });

  it("asks the disk about an output folder it has not listed", async () => {
    const [file] = await copies(1);
    const out = path.join(dir, "out");
    await touch(out, "The Matrix (1999).mkv");
    await touch(out, "The Matrix (1999) (1).srt");
    const [op] = await service().processFiles([file!], { destinationDir: out });
    expect(op!.destination).toBe(path.join(out, "The Matrix (1999) (1).mkv"));
    expect(op!.associatedFiles[0]!.destination).toBe(path.join(out, "The Matrix (1999) (1) (1).srt"));
  });

  it("a file that appears after its folder was listed is still never replaced", async () => {
    const files = await copies(2);
    const svc = service();
    const ops = await svc.processFiles(files);
    const late = ops[1]!.destination;
    await writeFile(late, "someone else's");
    await svc.executeRename(ops);
    expect(ops.map((op) => op.status)).not.toEqual(["completed", "completed"]);
    expect(existsSync(files[1]!)).toBe(true);
    expect(statSync(late).size).toBe("someone else's".length);
  });

  it("stops at once when canceled, even while a share hangs", async () => {
    const files = await copies(2);
    const out = path.join(dir, "share");
    share.prefix = out;
    const abort = new AbortController();
    const plan = service().processFiles(files, { destinationDir: out, signal: abort.signal });
    const canceled = expect(plan).rejects.toThrow("canceled");
    await vi.waitFor(() => expect(share.waiting).toHaveLength(1));
    abort.abort(new Error("canceled"));
    await canceled;

    // One abandoned question leaves room for another plan.
    await expect(service().processFiles(files)).resolves.toHaveLength(2);
    expect(share.waiting).toHaveLength(1);
  });
});
