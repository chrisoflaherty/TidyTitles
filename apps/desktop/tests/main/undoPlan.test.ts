/** AppController: undoing the rename in the list brings its plan back, made again from the disk. */

import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConfigService,
  createEpisode,
  createMovie,
  createParsedMusicInfo,
  createTVShow,
  type MovieProvider,
  type MusicParser,
  type TVProvider,
} from "@tidytitles/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppController, toEditableSettings } from "../../src/main/controller";
import { FakeMusicProvider } from "../../src/e2e/fakes";
import { EVENTS, type AppState, type EditableSettings, type SelectionRequest } from "../../src/shared/ipc";
import { KEYS_TOML } from "./helpers";

let dir: string;
let media: string;
/** Lookups, tag reads, and questions since the last reset. */
let work: string[];
/** Every status shown while a task ran. */
let busyStatuses: string[];

const number = (title: string) => Number(/\d+/.exec(title)?.[0] ?? 0);

/** "Ambig N" has three results, "Nomatch N" none, "Broken N" an error, everything else one. */
const movies: MovieProvider = {
  async searchMovie(title, year) {
    work.push(`search ${title}`);
    if (title.startsWith("Broken")) throw new Error("service down");
    if (title.startsWith("Nomatch")) return [];
    return Array.from({ length: title.startsWith("Ambig") ? 3 : 1 }, (_, i) =>
      createMovie({ id: number(title) * 10 + i, title: title.startsWith("Twin") ? "Twin" : `${title}${i ? ` Alt ${i}` : ""}`, originalTitle: title, year: year ?? 2001 }),
    );
  },
  async getMovie() {
    return undefined;
  },
};
const tv: TVProvider = {
  async searchShow(title) {
    work.push(`search ${title}`);
    return [createTVShow({ id: number(title), title, originalTitle: title, year: 2010 })];
  },
  async getShow() {
    return undefined;
  },
  async getEpisode(showId, season, episode) {
    work.push(`episode ${showId} ${season} ${episode}`);
    return createEpisode({ show: createTVShow({ id: showId, title: `Series ${showId}`, originalTitle: "", year: 2010 }), season, episode, title: `Title ${episode}` });
  },
};
/** Reads "artist|album|title|track" from the file itself. */
const musicParser: MusicParser = {
  canRead: () => true,
  async parse(file) {
    work.push(`tags ${path.basename(file)}`);
    const [artist, album, title, track] = (await readFile(file, "utf8")).split("|");
    return createParsedMusicInfo({ rawFilename: path.basename(file), source: "tags", ...(title ? { artist, album, title, trackNumber: Number(track) } : {}) });
  },
};

async function open(): Promise<AppController> {
  const configDir = path.join(dir, "config");
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  const controller: AppController = new AppController({
    config,
    platform: "darwin",
    sessionOverrides: { providers: { movieProvider: movies, tvProvider: tv, musicProvider: new FakeMusicProvider() }, musicParser },
    emit: (channel, payload) => {
      if (channel === EVENTS.state && (payload as AppState).busy) busyStatuses.push((payload as AppState).status.text);
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as SelectionRequest;
      work.push(`question ${request.filename}`);
      // The same answer for the same file, every time: an option, or a skip.
      const n = number(request.filename) % 4;
      queueMicrotask(() => controller.answerSelection(request.id, n === 3 ? null : n));
    },
  });
  await controller.init();
  await controller.setOptions({ recursive: true, coverArt: false });
  return controller;
}

async function touch(rel: string, content = rel) {
  const file = path.join(media, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

async function save(controller: AppController, change: (s: EditableSettings) => void) {
  const edited = toEditableSettings(controller.currentSettings);
  change(edited);
  expect(await controller.saveSettings(edited)).toMatchObject({ ok: true });
}

const FILES = ["Ambig 1 (2001).mkv", "Film 2 (2001).mkv", "Film 2 (2001).en.srt", "Nomatch 5.mkv"];
const idOf = (c: AppController, name: string) => c.getState().files.find((f) => f.name === name)!.id;
const newName = (c: AppController, name: string) => {
  const { files, operations } = c.getState();
  return path.basename(operations![files.findIndex((f) => f.name === name)]!.destination);
};
/** The plan as the window gets it. */
const planOf = (c: AppController) => {
  const { plan, files, operations } = c.getState();
  return JSON.parse(JSON.stringify({ plan, files, operations })) as unknown;
};
const onDisk = async () => (await readdir(media, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();

/** Add the files, fetch, and type a name for "Film 2". */
async function planned(files = FILES, change?: (s: EditableSettings) => void) {
  for (const f of files) await touch(f, f.endsWith(".mp3") ? "Queen|Opera|Song|1" : f);
  const c = await open();
  if (change) await save(c, change);
  await c.addPaths([media]);
  expect((await c.fetch()).kind).toBe("done");
  expect(await c.setFileName(idOf(c, "Film 2 (2001).mkv"), "Typed")).toEqual({ kind: "applied" });
  return c;
}

async function renamed(files = FILES, change?: (s: EditableSettings) => void) {
  const c = await planned(files, change);
  expect(await c.rename()).toMatchObject({ kind: "done", failures: [] });
  work = [];
  return c;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-undoplan-"));
  media = path.join(dir, "media");
  await mkdir(media);
  await mkdir(path.join(dir, "config"));
  await writeFile(path.join(dir, "config", "config.toml"), KEYS_TOML);
  work = [];
  busyStatuses = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("undoing the rename in the list", () => {
  it.each(["move", "copy", "hardlink"] as const)("brings the plan back without a lookup or a question, again and again (%s)", async (mode) => {
    const c = await planned(FILES, (s) => (s.output.transferMode = mode));
    const [plan, disk] = [planOf(c), await onDisk()];
    work = [];
    for (let i = 0; i < 2; i++) {
      await c.rename();
      expect(await onDisk()).not.toEqual(disk);
      expect(await c.undo()).toMatchObject({ kind: "done", undone: 2, missing: 0, kept: 0, failed: 0 });
      expect(planOf(c)).toEqual(plan);
      expect(await onDisk()).toEqual(disk);
      expect(c.getState()).toMatchObject({ busy: null, lastRename: null, status: { text: "Undid 2 renames. The list shows the new names.", tone: "success" } });
    }
    expect(work).toEqual([]);
    // One name can be fixed right away; the typed name and the answer stay.
    await c.setFileName(idOf(c, "Ambig 1 (2001).mkv"), "Fixed");
    await c.rename();
    expect((await readdir(media)).sort()).toEqual(expect.arrayContaining(["Fixed.mkv", "Nomatch 5.mkv", "Typed.en.srt", "Typed.mkv"]));
  });

  it("works from History, and after NFO files were written and removed", async () => {
    const c = await planned(FILES, (s) => (s.writeMetadata.nfo = true));
    const plan = planOf(c);
    await c.rename();
    expect(await readdir(media)).toContain("Typed.nfo");
    busyStatuses = [];
    await c.undoEntry(c.getState().lastRename!.timestamp);
    expect(planOf(c)).toEqual(plan);
    expect(busyStatuses).toEqual(["Undoing a rename…", "Undid 2 renames. Planning the new names…"]);
  });

  it("plans from the disk and the settings as they are now", async () => {
    const c = await renamed();
    await touch("Ambig 1 (2001).de.srt");
    // As the command-line tool would: the app has not read this yet.
    const file = path.join(dir, "config", "config.toml");
    await writeFile(file, `${await readFile(file, "utf8")}\n[templates]\nmovie = "{year} {title}"\n`);
    await c.undo();
    expect(newName(c, "Ambig 1 (2001).mkv")).toBe("2001 Ambig 1 Alt 1.mkv");
    expect(c.getState().operations![0]!.associatedFiles.map((a) => path.basename(a.destination))).toEqual(["2001 Ambig 1 Alt 1.de.srt"]);
    expect(newName(c, "Film 2 (2001).mkv")).toBe("Typed.mkv");
  });

  it("starts over with Fetch Metadata, as after any other plan", async () => {
    const c = await renamed();
    await c.undo();
    await c.fetch();
    expect(work).toContain("question Ambig 1 (2001).mkv");
    expect(newName(c, "Film 2 (2001).mkv")).toBe("Film 2 (2001).mkv");
  });
});

describe("undo without a plan, as before", () => {
  type Case = [string, (c: AppController) => unknown, string?];
  const cases: Case[] = [
    ["a renamed file is gone", () => rm(path.join(media, "Typed.mkv"))],
    ["a companion file is gone", () => rm(path.join(media, "Typed.en.srt"))],
    ["a file was replaced", async () => {
      // Made while the old file exists: a freed inode number may be used again at once (Linux).
      await writeFile(path.join(media, "other"), "other");
      await rename(path.join(media, "other"), path.join(media, "Typed.mkv"));
    }, "Undid 1 rename; 1 file left in place"],
    ["an old name is taken", () => touch("Film 2 (2001).mkv"), "Undid 1 rename; 1 failed"],
    ["the old name of a companion file is taken", () => touch("Film 2 (2001).en.srt"), "Undid 1 rename; 1 failed"],
    ["files were added", async (c) => c.addPaths([await touch("Film 7 (2001).mkv")])],
    ["a file was removed from the list", (c) => c.removeFiles([idOf(c, "Nomatch 5.mkv")])],
    ["the media type changed", (c) => c.setOptions({ mediaType: "movie" })],
    ["the provider changed", (c) => c.setOptions({ provider: "tmdb" })],
    ["a lookup setting changed", (c) => save(c, (s) => (s.metadata.language = "de-DE"))],
    ["the settings cannot be read", () => writeFile(path.join(dir, "config", "config.toml"), "[")],
    ["an output folder is missing now", (c) => save(c, (s) => (s.output.movie = path.join(dir, "missing")))],
  ];
  it.each(cases)("when %s", async (_name, change, status) => {
    const c = await renamed();
    await change(c);
    const outcome = await c.undo();
    expect(outcome.kind).toBe("done");
    expect(c.getState()).toMatchObject({ plan: "none", operations: null, busy: null });
    expect(c.getState().status.text).toBe(status ?? `Undid ${(outcome as { undone: number }).undone === 1 ? "1 rename" : "2 renames"}`);
    expect(work).toEqual([]);
  });

  it("when a lookup had failed, so the next fetch tries it again", async () => {
    const c = await renamed([...FILES, "Broken 6.mkv"]);
    await c.undo();
    expect(c.getState()).toMatchObject({ plan: "none", status: { text: "Undid 2 renames" } });
  });

  it("when a music file was moved, so its tags are read again", async () => {
    const c = await renamed([...FILES, "Song.mp3"]);
    expect(await readdir(media)).not.toContain("Song.mp3");
    await c.undo();
    expect(c.getState()).toMatchObject({ plan: "none", status: { text: "Undid 3 renames" } });
  });

  it("when planning fails: the undo is still reported as done", async () => {
    const c = await renamed();
    vi.spyOn(c as unknown as { createSession(): void }, "createSession").mockImplementation(() => {
      throw new Error("no session");
    });
    expect(await c.undo()).toMatchObject({ kind: "done", undone: 2 });
    expect(c.getState()).toMatchObject({ plan: "none", busy: null, status: { text: "Undid 2 renames", tone: "success" } });
  });

  it("until a stopped undo is finished", async () => {
    const c = await renamed();
    const config = c.configService;
    vi.spyOn(config, "replaceHistoryEntry").mockRejectedValueOnce(new Error("disk full"));
    expect(await c.undo()).toMatchObject({ kind: "error" });
    expect(c.getState().plan).toBe("renamed");
    // The files are back already, so nothing is left to undo.
    expect(await c.undo()).toMatchObject({ kind: "done", undone: 0, missing: 2 });
    expect(c.getState().plan).not.toBe("planned");
  });
});

describe("undoing another rename", () => {
  it("leaves no plan after an older entry, and later still undoes the one in the list", async () => {
    await touch("Old 9 (2001).mkv");
    const first = await open();
    await first.addPaths([media]);
    await first.fetch();
    await first.setFileName(idOf(first, "Old 9 (2001).mkv"), "Older");
    await first.rename();
    const older = first.getState().lastRename!.timestamp;
    first.clearFiles();
    for (const f of FILES) await touch(`new/${f}`);
    await first.addPaths([path.join(media, "new")]);
    await first.fetch();
    await first.rename();

    await first.undoEntry(older);
    expect(first.getState()).toMatchObject({ plan: "none", status: { text: "Undid 1 rename" } });
    await first.undo();
    expect(first.getState().files.map((f) => f.name)).toEqual(FILES.filter((f) => f.endsWith(".mkv")));
    expect(first.getState().plan).toBe("none");
  });

  it("does not take an older entry for the copies in the list", async () => {
    const c = await renamed(FILES, (s) => (s.output.transferMode = "copy"));
    const older = c.getState().lastRename!.timestamp;
    c.clearFiles();
    await c.addPaths([await touch("new/Film 8.mkv")]);
    await c.fetch();
    await c.rename();
    const { operations } = c.getState();
    await c.undoEntry(older);
    expect(c.getState()).toMatchObject({ plan: "renamed", operations, status: { text: "Undid 2 renames" } });
    await c.undo();
    expect(c.getState().plan).toBe("planned");
  });

  it("keeps the usual message when copies are undone while another plan is shown", async () => {
    const c = await renamed(FILES, (s) => (s.output.transferMode = "copy"));
    await c.fetch();
    await c.undo();
    expect(c.getState().status.text).toBe("Undid 2 renames");
  });
});

describe("the plan after an undo", () => {
  /** Small deterministic generator (mulberry32), so a failure can be repeated. */
  function random(seed: number) {
    let a = seed;
    const next = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { chance: (p: number) => next() < p, pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!, int: (n: number) => Math.floor(next() * n) };
  }

  const count = Number(process.env.UNDO_LIBRARIES ?? 36);
  it.each(Array.from({ length: count }, (_, i) => i + 1))("is the plan of a new fetch with the same answers and corrections (library %i)", async (seed) => {
    const r = random(seed);
    const conflict = (["skip", "overwrite", "auto_version"] as const)[seed % 3]!;
    const transfer = (["move", "copy", "hardlink"] as const)[Math.floor(seed / 3) % 3]!;
    for (let i = 1; i <= 12; i++) {
      const stem = `${r.pick(["", "a/", "b/"])}${r.pick([`Film ${i} (2001)`, `Film ${r.int(4)} (2001) 720p`, `Ambig ${i} (2002)`, `Nomatch ${i}`, `Twin ${i} (2003)`, `Series ${r.int(3)} S01E0${1 + r.int(5)}`])}`;
      await touch(`${stem}${r.pick([".mkv", ".mp4"])}`);
      for (const ext of [".en.srt", ".srt", ".nfo", "-poster.jpg"]) if (r.chance(0.3)) await touch(`${stem}${ext}`);
    }
    const music = r.chance(0.2);
    if (music) await touch("Track.mp3", "Queen|Opera|Song|1");
    // Files in the way of new names.
    for (const name of ["Film 1 (2001).mkv", "Twin (2003).mkv", "Film 3 (2001).en.srt"]) if (r.chance(0.4)) await touch(name);
    const out = path.join(dir, "out");
    await mkdir(out);
    await writeFile(path.join(out, "Film 1 (2001).mkv"), "in the way");

    const settings = (s: EditableSettings) => {
      s.templates.movie = r.pick(["{title} ({year})", "{title}", "{year}/{title}", "Same"]);
      s.conflictResolution = conflict;
      s.output = { movie: r.pick(["", out]), tv: r.pick(["", out]), music: "", transferMode: transfer };
      s.associatedFiles = { enabled: r.chance(0.8), subtitles: true, nfo: r.chance(0.5), images: r.chance(0.5) };
      s.writeMetadata.nfo = r.chance(0.3);
    };
    const c = await open();
    await save(c, settings);
    await c.addPaths([media]);
    expect((await c.fetch()).kind).toBe("done");

    const corrections: Array<(c: AppController) => Promise<unknown>> = [];
    for (let i = 0; i < 3; i++) {
      const id = r.pick(c.getState().files).id;
      const name = `Typed ${r.pick([0, i])}`;
      const correction = r.pick([
        (x: AppController) => x.setFileName(id, name),
        (x: AppController) => x.clearMatch(id),
        async (x: AppController) => {
          const found = await x.searchMatches(id, { mediaType: "movie", title: `Other ${i}` });
          return found.kind === "results" ? x.chooseMatch(found.searchId, 0, { applyToSimilar: false }) : found;
        },
      ]);
      if (((await correction(c)) as { kind: string }).kind === "applied") corrections.push(correction);
    }

    const { files } = c.getState();
    const outcome = await c.rename();
    if (outcome.kind === "nothing") return;
    expect(outcome).toMatchObject({ kind: "done", failures: [] });
    // The disk and the settings change before the undo, too.
    if (r.chance(0.3)) await touch(r.pick(files).path.slice(media.length + 1).replace(/\.\w+$/, ".de.srt"));
    if (r.chance(0.3)) await save(c, settings);
    const lost = r.chance(0.15);
    if (lost) await rm(c.getState().operations!.find((op) => op.status === "completed")!.destination, { force: true });
    work = [];
    const undone = await c.undo();
    expect(work).toEqual([]);
    if (undone.kind !== "done") throw new Error(undone.kind);
    if (lost) return expect(c.getState().plan).not.toBe("planned");
    // Everything that can come back does.
    if (undone.missing + undone.kept + undone.failed === 0 && !music) expect(c.getState().plan).toBe("planned");
    if (c.getState().plan !== "planned") return;

    const fresh = await open();
    await fresh.setOptions({ transferMode: c.getState().options.transferMode });
    (fresh as unknown as { files: unknown }).files = structuredClone(files);
    expect((await fresh.fetch()).kind).toBe("done");
    for (const correct of corrections) await correct(fresh);
    expect(planOf(c)).toEqual(planOf(fresh));
    expect(c.getState().files).toEqual(files);
  });
});
