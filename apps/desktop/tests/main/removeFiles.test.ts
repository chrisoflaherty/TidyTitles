/** AppController: removing files after a fetch keeps the plan of the others. */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConfigService,
  RenameService,
  createAlbum,
  createArtist,
  createEpisode,
  createMovie,
  createParsedMusicInfo,
  createTVShow,
  createTrack,
  type MovieProvider,
  type MusicParser,
  type MusicProvider,
  type Settings,
  type TVProvider,
} from "@tidytitles/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppController } from "../../src/main/controller";
import { EVENTS, type AppState, type SelectionRequest } from "../../src/shared/ipc";
import { KEYS_TOML } from "./helpers";

let dir: string;
let media: string;
let work: { lookups: number; questions: string[] };
let failing: string | undefined;
const NO_WORK = { lookups: 0, questions: [] };

const number = (text: string) => Number(/\d+/.exec(text)?.[0] ?? 0);
const look = (what: string) => {
  work.lookups += 1;
  if (failing && what.includes(failing)) throw new Error("service down");
};

/** "Ambig N" has three results, "Nomatch N" none, everything else one; "Twin N" files share a title. */
const movieProvider: MovieProvider = {
  async searchMovie(title) {
    look(title);
    if (title.startsWith("Nomatch")) return [];
    return Array.from({ length: title.startsWith("Ambig") ? 3 : 1 }, (_, i) =>
      createMovie({ id: number(title) * 10 + i, title: title.startsWith("Twin") ? "Twin" : `${title}${i ? ` Alt ${i}` : ""}`, originalTitle: title, year: 2001 }),
    );
  },
  getMovie: async () => undefined,
};
const tvProvider: TVProvider = {
  async searchShow(title) {
    look(title);
    return Array.from({ length: title.startsWith("Ambig") ? 3 : 1 }, (_, i) =>
      createTVShow({ id: number(title) * 10 + i, title: `${title}${i ? ` Alt ${i}` : ""}`, originalTitle: title, year: 2010 }),
    );
  },
  getShow: async () => undefined,
  async getEpisode(showId, season, episode) {
    look(`episode ${episode}`);
    const show = createTVShow({ id: showId, title: `Series ${showId}`, originalTitle: "", year: 2010 });
    return createEpisode({ show, season, episode, title: `Title ${episode}`, airDate: "2010-01-01" });
  },
};
const artist = createArtist({ id: "a", name: "Queen" });
const albums = ["Opera", "Hits"].map((title) => createAlbum({ id: title, title, artist, year: 1975 }));
const musicProvider: MusicProvider = {
  async searchRecording(title) {
    look(title);
    return albums.map((album) => createTrack({ id: `${title}-${album.id}`, title, artist, album, trackNumber: number(title) }));
  },
  searchRelease: async () => [],
  getRecording: async () => undefined,
  getRelease: async () => undefined,
};
/** The file's text is its title tag; there is no album tag, so the album is a question. */
const musicParser: MusicParser = {
  canRead: () => true,
  async parse(file) {
    const title = await readFile(file, "utf8");
    return createParsedMusicInfo({ rawFilename: path.basename(file), source: "tags", ...(title ? { artist: "Queen", title } : {}) });
  },
};

/** The same answer for the same question every time: an option, or a skip. */
const answerFor = (r: SelectionRequest) => (r.kind === "track" ? 1 : [0, 1, 2, null][number(r.filename) % 4]!);

async function open(change: Partial<Settings> = {}) {
  const configDir = await mkdtemp(path.join(dir, "config-"));
  await writeFile(path.join(configDir, "config.toml"), KEYS_TOML);
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  await config.save({ ...(await config.load()), ...change });
  const states: AppState[] = [];
  const controller: AppController = new AppController({
    config,
    platform: "darwin",
    sessionOverrides: { providers: { movieProvider, tvProvider, musicProvider }, musicParser },
    emit: (channel, payload) => {
      if (channel === EVENTS.state) states.push(payload as AppState);
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as SelectionRequest;
      work.questions.push(request.filename);
      queueMicrotask(() => controller.answerSelection(request.id, answerFor(request)));
    },
  });
  await controller.init();
  return { controller, config, states };
}

async function touch(name: string) {
  const file = path.join(media, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, name.endsWith(".mp3") ? path.basename(name, ".mp3") : "");
  return file;
}

async function fetched(names: string[], change?: Partial<Settings>) {
  for (const name of names) await touch(name);
  const app = await open(change);
  app.controller.setOptions({ recursive: true });
  await app.controller.addPaths([media]);
  expect((await app.controller.fetch()).kind).toBe("done");
  work = { lookups: 0, questions: [] };
  return app;
}

const idOf = (c: AppController, name: string) => c.getState().files.find((f) => f.name === name)!.id;
const opOf = (c: AppController, name: string) => {
  const { files, operations } = c.getState();
  expect(operations).toHaveLength(files.length);
  return operations![files.findIndex((f) => f.name === name)]!;
};
const nameOf = (c: AppController, name: string) => path.basename(opOf(c, name).destination);
const remove = (c: AppController, ...names: string[]) => c.removeFiles(names.map((name) => idOf(c, name)));

async function choose(c: AppController, id: number, title: string) {
  const search = await c.searchMatches(id, { mediaType: "movie", title });
  if (search.kind !== "results") throw new Error(search.kind);
  expect(await c.chooseMatch(search.searchId, 0, { applyToSimilar: false })).toMatchObject({ kind: "applied" });
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-remove-"));
  media = path.join(dir, "media");
  await mkdir(media);
  work = { lookups: 0, questions: [] };
  failing = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("removing files after a fetch", () => {
  it("leaves the others ready to rename: no lookup, no question, no new plan", async () => {
    const { controller: c, states } = await fetched(["Ambig 1.mkv", "Ambig 2.mkv", "Movie 3.mkv", "Movie 3.en.srt", "Movie 4.mkv"]);
    const kept = ["Ambig 1.mkv", "Movie 3.mkv", "Movie 4.mkv"].map((name) => opOf(c, name));
    const plan = vi.spyOn(RenameService.prototype, "generatePreview");
    states.length = 0;
    const removing = remove(c, "Ambig 2.mkv");
    // Done at once, so the next key press is not refused.
    expect(c.isBusy).toBe(false);
    await removing;
    expect(plan).not.toHaveBeenCalled();
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ plan: "planned", busy: null, status: { text: "Removed 1 file from the list" } });
    c.getState().operations!.forEach((op, i) => expect(op).toBe(kept[i]));
    expect(work).toEqual(NO_WORK);
    expect(await c.rename()).toMatchObject({ kind: "done", summary: { completed: 3 }, associatedRenamed: 1 });
    expect((await readdir(media)).sort()).toEqual(["Ambig 1 Alt 1 (2001).mkv", "Ambig 2.mkv", "Movie 3 (2001).en.srt", "Movie 3 (2001).mkv", "Movie 4 (2001).mkv"]);
  });

  it("keeps typed names, chosen and cleared matches, skipped questions, and failed lookups", async () => {
    failing = "Movie 6";
    const { controller: c } = await fetched(["Ambig 1.mkv", "Ambig 3.mkv", "Movie 2.mkv", "Movie 4.mkv", "Movie 5.mkv", "Movie 6.mkv"]);
    await c.setFileName(idOf(c, "Ambig 1.mkv"), "Mine");
    await choose(c, idOf(c, "Movie 2.mkv"), "Other 9");
    await c.clearMatch(idOf(c, "Movie 4.mkv"));
    work = { lookups: 0, questions: [] };
    await remove(c, "Movie 5.mkv");
    expect(nameOf(c, "Ambig 1.mkv")).toBe("Mine.mkv");
    expect(nameOf(c, "Movie 2.mkv")).toBe("Other 9 (2001).mkv");
    expect(opOf(c, "Movie 4.mkv").skipReason).toBe("match_cleared");
    expect(opOf(c, "Ambig 3.mkv").skipReason).toBe("no_match");
    expect(opOf(c, "Movie 6.mkv").skipReason).toBe("lookup_failed");
    expect(work).toEqual(NO_WORK);
    // The plan can still be corrected.
    expect(await c.setFileName(idOf(c, "Ambig 1.mkv"), null)).toEqual({ kind: "applied" });
    expect(nameOf(c, "Ambig 1.mkv")).toBe("Ambig 1 Alt 1 (2001).mkv");
  });

  it("gives a name that becomes free to the file that wanted it", async () => {
    const { controller: c, states } = await fetched(["Twin 1.mkv", "Twin 2.mkv", "Twin 2.en.srt", "Movie 3.mkv"]);
    expect(opOf(c, "Twin 2.mkv").skipReason).toBe("duplicate_destination");
    states.length = 0;
    await remove(c, "Twin 1.mkv");
    expect(opOf(c, "Twin 2.mkv")).toMatchObject({ status: "pending", destination: path.join(media, "Twin (2001).mkv") });
    expect(opOf(c, "Twin 2.mkv").associatedFiles.map((a) => path.basename(a.destination))).toEqual(["Twin (2001).en.srt"]);
    expect(work).toEqual(NO_WORK);
    // Rows and operations match in every state the window gets.
    for (const s of states) s.operations!.forEach((op, i) => expect(op.source).toBe(s.files[i]!.path));
    expect(states.map((s) => s.busy)).toEqual(["correcting", null]);
  });

  it("numbers the others again with the conflict setting that adds numbers", async () => {
    const { controller: c } = await fetched(["Twin 1.mkv", "Twin 2.mkv", "Twin 3.mkv"], { conflictResolution: "auto_version" });
    expect(["Twin 1.mkv", "Twin 2.mkv", "Twin 3.mkv"].map((n) => nameOf(c, n))).toEqual(["Twin (2001).mkv", "Twin (2001) (1).mkv", "Twin (2001) (2).mkv"]);
    await remove(c, "Twin 2.mkv");
    expect(["Twin 1.mkv", "Twin 3.mkv"].map((n) => nameOf(c, n))).toEqual(["Twin (2001).mkv", "Twin (2001) (1).mkv"]);
  });

  it("notices a conflict that is only between companion files", async () => {
    // The videos end up as Same.mkv and Same.mp4, but both subtitles want Same.en.srt.
    const { controller: c } = await fetched(["Movie 1.mkv", "Movie 1.en.srt", "Movie 2.mp4", "Movie 2.en.srt"]);
    await c.setFileName(idOf(c, "Movie 1.mkv"), "Same");
    await c.setFileName(idOf(c, "Movie 2.mp4"), "Same");
    expect(opOf(c, "Movie 2.mp4")).toMatchObject({ status: "pending", associatedFiles: [] });
    await remove(c, "Movie 1.mkv");
    expect(opOf(c, "Movie 2.mp4").associatedFiles.map((a) => path.basename(a.destination))).toEqual(["Same.en.srt"]);
  });

  it("keeps an open match search usable, except for the removed file", async () => {
    const { controller: c } = await fetched(["Movie 1.mkv", "Movie 2.mkv", "Movie 3.mkv"]);
    const id = idOf(c, "Movie 3.mkv");
    const search = await c.searchMatches(id, { mediaType: "movie", title: "Other 9" });
    if (search.kind !== "results") throw new Error(search.kind);
    await remove(c, "Movie 1.mkv");
    expect(await c.chooseMatch(search.searchId, 0, { applyToSimilar: false })).toMatchObject({ kind: "applied" });
    expect(nameOf(c, "Movie 3.mkv")).toBe("Other 9 (2001).mkv");
    expect(nameOf(c, "Movie 2.mkv")).toBe("Movie 2 (2001).mkv");
    await remove(c, "Movie 3.mkv");
    expect(await c.chooseMatch(search.searchId, 0, { applyToSimilar: false })).toEqual({ kind: "unavailable" });
    expect(c.getMatchContext(id)).toEqual({ kind: "unavailable" });
  });

  it("does nothing during a fetch, a correction, or a rename", async () => {
    const { controller: c } = await fetched(["Movie 1.mkv", "Movie 2.mkv"]);
    const [first] = c.getState().files;
    for (const task of [() => c.fetch(), () => c.setFileName(first!.id, "Mine"), () => c.rename()]) {
      const running = task();
      // `setFileName` becomes busy once it has read the current name.
      await vi.waitFor(() => expect(c.isBusy).toBe(true), { interval: 0 });
      await c.removeFiles([first!.id]);
      expect(c.getState().files).toHaveLength(2);
      await running;
    }
  });

  it("has no plan left after the last file, a finished rename, or a rename that stopped", async () => {
    const { controller: c } = await fetched(["Movie 1.mkv", "Movie 2.mkv"]);
    await remove(c, "Movie 1.mkv", "Movie 2.mkv");
    expect(c.getState()).toMatchObject({ files: [], operations: null, plan: "none" });

    await c.addPaths([media]);
    await c.fetch();
    opOf(c, "Movie 1.mkv").status = "failed";
    await remove(c, "Movie 2.mkv");
    expect(c.getState()).toMatchObject({ operations: null, plan: "none" });

    await c.fetch();
    await c.rename();
    await c.addPaths([await touch("Movie 3.mkv")]);
    await c.fetch();
    await c.rename();
    expect(c.getState().plan).toBe("renamed");
    await remove(c, "Movie 3 (2001).mkv");
    expect(c.getState()).toMatchObject({ operations: null, plan: "none" });
  });

  it("says so when the others cannot be planned again", async () => {
    const { controller: c } = await fetched(["Twin 1.mkv", "Twin 2.mkv"]);
    vi.spyOn(RenameService.prototype, "generatePreview").mockRejectedValue(new Error("disk trouble"));
    await remove(c, "Twin 1.mkv");
    expect(c.getState()).toMatchObject({ plan: "none", operations: null, busy: null, status: { tone: "error", text: "Could not update the new names: disk trouble. Fetch metadata again." } });
  });

  it("looks everything up afresh when the user fetches", async () => {
    const { controller: c } = await fetched(["Ambig 1.mkv", "Movie 2.mkv", "Movie 3.mkv"]);
    await c.setFileName(idOf(c, "Movie 2.mkv"), "Mine");
    await remove(c, "Movie 3.mkv");
    await c.fetch();
    expect(work).toEqual({ lookups: 2, questions: ["Ambig 1.mkv"] });
    expect(nameOf(c, "Movie 2.mkv")).toBe("Movie 2 (2001).mkv");
  });
});

/** Libraries to compare; set REMOVE_SEEDS for a longer run. */
const SEEDS = Number(process.env.REMOVE_SEEDS ?? 24);

describe("the plan after removing files", () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))("is the plan a fetch of the shorter list makes (library %i)", async (seed) => {
    let state = seed * 7919;
    const int = (n: number) => (state = (state * 48271) % 2147483647) % n;
    const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;

    const out = path.join(dir, "out");
    await mkdir(out);
    const names = new Set<string>();
    for (let i = 0; i < 16; i++) {
      const folder = pick(["", "a/", "b/"]);
      const stem = pick([`Ambig ${int(4)}`, `Twin ${int(4)}`, `Nomatch ${i}`, `Movie ${int(4)}`, `Movie ${int(4)} 720p`, `Ambig ${int(4)} S01E0${1 + int(3)}`, `Show ${int(2)} S01E0${1 + int(3)}`]);
      names.add(`${folder}${stem}${pick([".mkv", ".mp4"])}`);
      for (const ext of [".en.srt", ".nfo", "-poster.jpg", ".srt"]) if (int(3) === 0) names.add(`${folder}${stem}${ext}`);
    }
    for (let i = 0; i < 3; i++) names.add(`${pick(["m", "n"])}/Song ${int(4)}.mp3`);
    // Files in the way of new names.
    for (const name of ["Twin (2001).mkv", "Movie 1 (2001).en.srt"]) if (int(2)) names.add(name);
    if (int(2)) await writeFile(path.join(out, "Twin (2001).mkv"), "");

    const base = (await open()).controller.currentSettings;
    const change: Partial<Settings> = {
      conflictResolution: pick(["skip", "overwrite", "auto_version"]),
      templates: { ...base.templates, movie: pick(["{title} ({year})", "{title}", "Same"]) },
      associatedFiles: { ...base.associatedFiles, images: true, nfo: true },
      output: { ...base.output, movie: pick(["", out]), tv: pick(["", out]), transferMode: pick(["move", "copy", "hardlink"]) },
    };
    const { controller: c } = await fetched([...names].filter((n) => !existsSync(path.join(media, n))), change);

    /** Corrections made so far, to make them again in the new app. */
    const corrections: { path: string; apply: (c: AppController, id: number) => Promise<unknown> }[] = [];
    for (let step = 0; step < 5; step++) {
      if (int(2)) {
        const file = pick(c.getState().files);
        const [typed, title] = [`Typed ${int(2)}`, `Movie ${int(4)}`];
        const apply = pick([
          (c: AppController, id: number) => c.setFileName(id, typed),
          (c: AppController, id: number) => c.clearMatch(id),
          ...(file.kind === "video" ? [(c: AppController, id: number) => choose(c, id, title)] : []),
        ]);
        await apply(c, file.id);
        corrections.push({ path: file.path, apply });
      }
      work = { lookups: 0, questions: [] };
      const { files } = c.getState();
      const removed = files.filter((_, i) => i > 0 && int(6) === 0).map((f) => f.id);
      await c.removeFiles(removed.length ? removed : files.length > 1 ? [pick(files).id] : []);
      expect(work).toEqual(NO_WORK);

      const { controller: fresh } = await open(change);
      await fresh.addPaths(c.getState().files.map((f) => f.path));
      await fresh.fetch();
      for (const { path: p, apply } of corrections) {
        const file = fresh.getState().files.find((f) => f.path === p);
        if (file) await apply(fresh, file.id);
      }
      // `sequence` only orders corrections; its numbers may have gaps.
      const plan = (c: AppController) => JSON.parse(JSON.stringify(c.getState().operations, (key, value) => (key === "sequence" ? undefined : value))) as unknown;
      expect(plan(c), `step ${step}`).toEqual(plan(fresh));
    }
  });
});
