/** What a correction reads from the disk, and that its plan equals a full re-plan. */
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictStrategy } from "../src/conflictResolution";
import { PlanCorrector } from "../src/matchCorrection";
import { createEpisode, createMovie, createTVShow } from "../src/models";
import { FileRenamer } from "../src/renamer";
import { RenameService, type PlannedOperation, type RenameServiceOptions } from "../src/renameService";
import type { TransferMode } from "../src/transfer";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-correction-disk-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(dir, { recursive: true, force: true });
});

const show = createTVShow({ id: 1, title: "Show", originalTitle: "Show", year: 2010 });
const movie = (title: string, year = 2000) => createMovie({ id: 1, title, originalTitle: title, year });

function service(options: RenameServiceOptions = {}): RenameService {
  return new RenameService({
    movieProvider: { searchMovie: async (title) => (title === "Unknown" ? [] : [movie(title)]), getMovie: async () => undefined },
    tvProvider: {
      searchShow: async () => [show],
      getShow: async () => undefined,
      getEpisode: async (_id, season, episode) => createEpisode({ show, season, episode, title: `Part ${episode}` }),
    },
    ...options,
  });
}

async function put(...files: string[]): Promise<string[]> {
  const paths = files.map((file) => path.join(dir, file));
  for (const file of paths) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, path.relative(dir, file));
  }
  return paths;
}

async function plan(svc: RenameService, files: string[], destinationDir?: string) {
  const ops = await svc.processFiles(files, destinationDir ? { destinationDir } : {});
  return new PlanCorrector(svc, ops, destinationDir ? { destinationDir } : {});
}

/** Folders listed while `run` runs, relative to the test folder. */
async function listed(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(fs.promises, "readdir");
  syncBuiltinESMExports();
  await run();
  const folders = spy.mock.calls.map(([folder]) => path.relative(dir, String(folder))).sort();
  spy.mockRestore();
  syncBuiltinESMExports();
  return folders;
}

const companions = (op: PlannedOperation | undefined) => op!.associatedFiles.map((a) => path.basename(a.destination));

describe("what a correction reads", () => {
  const setup = async (svc = service()) => {
    const names = ["Alpha", "Beta", "Gamma", "Delta"];
    const videos = await put(...names.map((name) => `${name}/${name}.mkv`));
    await put(...names.map((name) => `${name}/${name}.en.srt`));
    return plan(svc, videos);
  };

  it("lists only the corrected file's folder", async () => {
    const corrector = await setup();
    expect(await listed(() => corrector.setName(1, "Typed"))).toEqual(["Beta"]);
    expect(await listed(() => corrector.clearMatch(2))).toEqual([]);
    const query = { mediaType: "movie" as const, title: "Other" };
    expect(await listed(() => corrector.chooseMatch(2, query, movie("Other")))).toEqual(["Gamma"]);
    expect(corrector.operations.map((op) => op.associatedFiles.length)).toEqual([1, 1, 1, 1]);
  });

  it("lists every changed file's folder when a show goes to similar files", async () => {
    const videos = await put("a/Show.S01E01.mkv", "b/Show.S01E02.mkv", "c/Alpha.mkv");
    const corrector = await plan(service(), videos);
    const query = { mediaType: "tv_episode" as const, title: "Show" };
    expect(await listed(() => corrector.chooseMatch(0, query, show, { applyToSimilar: true }))).toEqual(["a", "b"]);
  });

  it("reads the old and the new destination folder when listed files are in them", async () => {
    const videos = await put("a/Alpha.mkv", "old/Beta.mkv", "new/Gamma.mkv", "other/Delta.mkv");
    const svc = service();
    const files = await svc.parseFiles(videos);
    await svc.fetchMetadata(files);
    const destinationDir = (file: (typeof files)[number]) =>
      file !== files[0] ? undefined : path.join(dir, file.matchedMetadata?.kind === "movie" && file.matchedMetadata.year === 2000 ? "old" : "new");
    const corrector = new PlanCorrector(svc, await svc.generatePreview(files, destinationDir), { destinationDir });
    const query = { mediaType: "movie" as const, title: "Alpha" };
    expect(await listed(() => corrector.chooseMatch(0, query, movie("Alpha", 2001)))).toEqual(["a", "new", "old"]);
  });

  it("reads a file the plan had not asked about, once its name is free", async () => {
    const videos = await put("a/Alpha.mkv", "b/Alpha.mkv", "c/Beta.mkv");
    await put("b/Alpha.srt");
    const corrector = await plan(service(), videos, path.join(dir, "out"));
    expect(corrector.operations[1]!.skipReason).toBe("duplicate_destination");
    expect(await listed(() => corrector.setName(0, "Typed"))).toEqual(["a", "b"]);
    expect(companions(corrector.operations[1])).toEqual(["Alpha (2000).srt"]);
  });

  it.each<[string, ConflictStrategy, TransferMode]>([
    ["auto_version", "auto_version", "move"],
    ["overwrite", "overwrite", "move"],
    ["hard links", "skip", "hardlink"],
  ])("reads every folder with %s", async (_name, conflictStrategy, transferMode) => {
    const corrector = await setup(service({ conflictStrategy, fileRenamer: new FileRenamer({ transferMode }) }));
    expect(await listed(() => corrector.setName(1, "Typed"))).toEqual(["Alpha", "Beta", "Delta", "Gamma"]);
  });

  it("reads every folder in a full re-plan, and with a service that did not make the plan", async () => {
    const corrector = await setup();
    const all = ["Alpha", "Beta", "Delta", "Gamma"];
    expect(await listed(() => corrector.replan())).toEqual(all);
    const other = new PlanCorrector(service(), corrector.operations);
    expect(await listed(() => other.setName(1, "Typed"))).toEqual(all);
  });
});

describe("files that change on disk after the plan", () => {
  it("sees them for the corrected file only; renaming checks the rest and loses nothing", async () => {
    const videos = await put("a/Alpha.mkv", "b/Beta.mkv", "c/Gamma.mkv", "d/Delta.mkv");
    const [gone] = await put("b/Beta.srt");
    const svc = service();
    const corrector = await plan(svc, videos);

    await unlink(gone!);
    // Added: next to the corrected file, next to another, and at another file's new names.
    await put("a/Alpha.srt", "c/Gamma.srt", "d/Delta (2000).mkv");
    await corrector.setName(0, "Typed");
    expect(corrector.operations.map(companions)).toEqual([["Typed.srt"], ["Beta (2000).srt"], [], []]);

    const done = await svc.executeRename(corrector.operations);
    expect(done.map((op) => op.status)).toEqual(["completed", "completed", "completed", "skipped"]);
    expect(done[1]!.errorMessage).toContain("Associated files: Beta.srt: Source file does not exist");
    expect(done[1]!.associatedFiles).toEqual([]);
    expect(done[3]!.skipReason).toBe("would_overwrite");
    const tree = (await readdir(dir, { recursive: true })).filter((name) => path.extname(name)).sort();
    expect(tree).toEqual([
      "a/Typed.mkv", "a/Typed.srt", "b/Beta (2000).mkv", "c/Gamma (2000).mkv", "c/Gamma.srt",
      "d/Delta (2000).mkv", "d/Delta.mkv",
    ].map((name) => path.normalize(name)));
    expect(await readFile(path.join(dir, "d/Delta (2000).mkv"), "utf8")).toBe(path.normalize("d/Delta (2000).mkv"));
  });
});

describe("a change in another folder before a correction", () => {
  const at = (root: string, file: string) => path.join(dir, root, file);
  it.each<[string, (root: string) => Promise<void>]>([
    ["subtitle added", (root) => writeFile(at(root, "b/Beta.srt"), "late")],
    ["subtitle deleted", (root) => unlink(at(root, "b/Beta.en.srt"))],
    ["subtitle renamed", (root) => rename(at(root, "b/Beta.en.srt"), at(root, "b/other.srt"))],
    ["new name taken", (root) => writeFile(at(root, "b/Beta (2000).mkv"), "late")],
    ["new subtitle name taken", (root) => writeFile(at(root, "b/Beta (2000).en.srt"), "late")],
    ["video deleted", (root) => unlink(at(root, "b/Beta.mkv"))],
  ])("%s: gives what a full re-plan gives when the change comes right after it", async (_name, change) => {
    const run = async (root: string, changeFirst: boolean) => {
      const videos = await put(`${root}/a/Alpha.mkv`, `${root}/b/Beta.mkv`);
      await put(`${root}/b/Beta.en.srt`);
      for (const file of [...videos, at(root, "b/Beta.en.srt")]) await writeFile(file, path.basename(file));
      const svc = service();
      const corrector = await plan(svc, videos);
      if (changeFirst) await change(root);
      await corrector.setName(0, "Typed");
      if (!changeFirst) {
        await corrector.replan();
        await change(root);
      }
      const done = await svc.executeRename(corrector.operations);
      const names = (await readdir(path.join(dir, root), { recursive: true })).filter((name) => path.extname(name)).sort();
      return {
        plan: done.map((op) => [op.status, op.skipReason, op.errorMessage?.replaceAll(root, ""), companions(op)]),
        files: await Promise.all(names.map(async (name) => [name, await readFile(at(root, name), "utf8")])),
      };
    };
    expect(await run("before", true)).toEqual(await run("after", false));
  });
});

describe("corrections in a row", () => {
  /** Mulberry32. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  it("equal a full re-plan after every step", async () => {
    const stems = ["Alpha", "alpha", "Alpha.x", "Beta", "Be\u0301ta", "B\u00e9ta", "Unknown", "Show S01E01", "Show S01E02", "Typed"];
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
      const root = `r${seed}`;
      const videos = new Set<string>();
      for (let i = 0; i < 9; i++) {
        const base = `${root}/${pick(["a", "b", "c"])}/${pick(stems)}`;
        const [video] = await put(`${base}.mkv`);
        videos.add(video!);
        if (next() < 0.6) await put(`${base}${pick([".srt", ".en.srt", ".SRT", ".nfo"])}`);
      }
      const corrector = await plan(service(), [...videos], next() < 0.5 ? path.join(dir, root, "a") : undefined);
      for (let step = 0; step < 6; step++) {
        const index = Math.floor(next() * videos.size);
        const action = pick(["name", "name", "reset", "clear", "movie", "show"]);
        if (action === "name") await corrector.setName(index, pick(["Typed", "alpha", "Beta (2000)", "B\u00e9ta"]));
        else if (action === "reset") await corrector.setName(index, null);
        else if (action === "clear") await corrector.clearMatch(index);
        else if (action === "movie") {
          await corrector.chooseMatch(index, { mediaType: "movie", title: "x" }, movie(pick(["Alpha", "Beta", "Béta"])));
        } else {
          await corrector.chooseMatch(index, { mediaType: "tv_episode", title: "Show", season: 1, episode: 1 }, show, { applyToSimilar: true });
        }
        const full = new PlanCorrector(service(), corrector.operations, corrector.options);
        expect(corrector.operations, `seed ${seed}, step ${step}, ${action}`).toEqual(await full.replan());
      }
    }
  });
});
