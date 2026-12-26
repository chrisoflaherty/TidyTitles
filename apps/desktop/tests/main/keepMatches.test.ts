/** AppController: files added to a fetched list keep the matches, answers, and names the list already has. */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConfigService,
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
  type PlannedMediaFile,
  type TVProvider,
} from "@tidytitles/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppController } from "../../src/main/controller";
import { EVENTS, type SelectionRequest } from "../../src/shared/ipc";
import { KEYS_TOML } from "./helpers";

let dir: string;
let media: string;
let lookups: string[];
let questions: string[];
let failing: string | undefined;
/** Picks the answer; "cancel" cancels the fetch. */
let answer: (request: SelectionRequest) => number | null | "cancel";

const number = (text: string) => Number(/\d+/.exec(text)?.[0] ?? 0);
const look = (what: string) => {
  lookups.push(what);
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
/** Every song is on both albums, with its own recording ids. */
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
    const title = existsSync(file) ? await readFile(file, "utf8") : "";
    return createParsedMusicInfo({ rawFilename: path.basename(file), source: "tags", ...(title ? { artist: "Queen", title } : {}) });
  },
};

async function open() {
  const configDir = await mkdtemp(path.join(dir, "config-"));
  await writeFile(path.join(configDir, "config.toml"), KEYS_TOML);
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  const controller: AppController = new AppController({
    config,
    platform: "darwin",
    sessionOverrides: { providers: { movieProvider, tvProvider, musicProvider }, musicParser },
    emit: (channel, payload) => {
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as SelectionRequest;
      questions.push(request.filename);
      const choice = answer(request);
      queueMicrotask(() => (choice === "cancel" ? controller.cancelFetch() : controller.answerSelection(request.id, choice)));
    },
  });
  await controller.init();
  return { controller, config };
}

async function touch(name: string) {
  const file = path.join(media, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, name.endsWith(".mp3") ? path.basename(name, ".mp3") : "");
  return file;
}

/** What `WatchManager` does with files that arrived; returns the work it took. */
async function arrive(controller: AppController, ...names: string[]) {
  lookups = [];
  questions = [];
  const files = await Promise.all(names.map(touch));
  await controller.addPaths(files);
  const outcome = await controller.fetch({ keepMatches: true });
  return { kind: outcome.kind, lookups, questions };
}

const idOf = (controller: AppController, name: string) => controller.getState().files.find((f) => f.name === name)!.id;
const opOf = (controller: AppController, name: string) => {
  const { files, operations } = controller.getState();
  expect(operations).toHaveLength(files.length);
  return operations![files.findIndex((f) => f.name === name)]!;
};
const nameOf = (controller: AppController, name: string) => path.basename(opOf(controller, name).destination);

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-keep-"));
  media = path.join(dir, "media");
  await mkdir(media);
  lookups = [];
  questions = [];
  failing = undefined;
  answer = () => 1;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("files added for review", () => {
  it("looks up and asks about only the new file", async () => {
    const { controller } = await open();
    for (let i = 1; i <= 5; i++) {
      const name = `Ambig ${i}.mkv`;
      expect(await arrive(controller, name)).toEqual({ kind: "done", lookups: [`Ambig ${i}`], questions: [name] });
    }
    for (let i = 1; i <= 5; i++) expect(nameOf(controller, `Ambig ${i}.mkv`)).toBe(`Ambig ${i} Alt 1 (2001).mkv`);
  });

  it("keeps typed names, chosen and cleared matches, and skipped questions", async () => {
    const { controller } = await open();
    answer = (r) => (r.filename.includes("4") ? null : 1);
    await arrive(controller, "Ambig 1.mkv", "Ambig 2.mkv", "Movie 3.mkv", "Ambig 4.mkv");
    await controller.setFileName(idOf(controller, "Ambig 1.mkv"), "Mine");
    const search = await controller.searchMatches(idOf(controller, "Ambig 2.mkv"), { mediaType: "movie", title: "Other 9" });
    if (search.kind !== "results") throw new Error(search.kind);
    await controller.chooseMatch(search.searchId, 0, { applyToSimilar: false });
    await controller.clearMatch(idOf(controller, "Movie 3.mkv"));

    expect(await arrive(controller, "Alpha 5.mkv")).toEqual({ kind: "done", lookups: ["Alpha 5"], questions: [] });
    expect(nameOf(controller, "Ambig 1.mkv")).toBe("Mine.mkv");
    expect(nameOf(controller, "Ambig 2.mkv")).toBe("Other 9 (2001).mkv");
    expect(opOf(controller, "Movie 3.mkv").skipReason).toBe("match_cleared");
    expect(opOf(controller, "Ambig 4.mkv").skipReason).toBe("no_match");
    expect(nameOf(controller, "Alpha 5.mkv")).toBe("Alpha 5 (2001).mkv");
  });

  it("does not ask the same question for the next episode or the next track of an album", async () => {
    const { controller } = await open();
    expect((await arrive(controller, "Ambig 1 S01E01.mkv")).questions).toHaveLength(1);
    expect((await arrive(controller, "Ambig 1 S01E02.mkv")).questions).toEqual([]);
    expect(nameOf(controller, "Ambig 1 S01E02.mkv")).toContain("Series 11");
    expect((await arrive(controller, "a/Song 1.mp3")).questions).toHaveLength(1);
    expect((await arrive(controller, "a/Song 2.mp3")).questions).toEqual([]);
    expect(opOf(controller, "Song 2.mp3").mediaFile.matchedMetadata).toMatchObject({ album: { title: "Hits" } });
    // Another folder is another album.
    expect((await arrive(controller, "b/Song 3.mp3")).questions).toHaveLength(1);
    // A skipped question stays skipped too.
    answer = () => null;
    expect((await arrive(controller, "Ambig 2 S01E01.mkv")).questions).toHaveLength(1);
    expect((await arrive(controller, "Ambig 2 S01E02.mkv")).questions).toEqual([]);
  });

  it("asks once more after the answer was corrected", async () => {
    const { controller } = await open();
    await arrive(controller, "Ambig 1 S01E01.mkv");
    const id = idOf(controller, "Ambig 1 S01E01.mkv");
    const search = await controller.searchMatches(id, { mediaType: "tv_episode", title: "Ambig 1", season: 1, episode: 1 });
    if (search.kind !== "results") throw new Error(search.kind);
    await controller.chooseMatch(search.searchId, 2, { applyToSimilar: false });
    answer = () => 2;
    expect((await arrive(controller, "Ambig 1 S01E02.mkv")).questions).toHaveLength(1);
    expect((await arrive(controller, "Ambig 1 S01E03.mkv")).questions).toEqual([]);
    for (const e of [1, 2, 3]) expect(nameOf(controller, `Ambig 1 S01E0${e}.mkv`)).toContain("Series 12");
  });

  it("retries failed lookups without asking their question again", async () => {
    const { controller } = await open();
    failing = "episode 1";
    await arrive(controller, "Ambig 1 S01E01.mkv", "Movie 2.mkv");
    expect(opOf(controller, "Ambig 1 S01E01.mkv").skipReason).toBe("lookup_failed");
    failing = undefined;
    expect(await arrive(controller, "Movie 3.mkv")).toEqual({ kind: "done", lookups: expect.arrayContaining(["Ambig 1", "episode 1", "Movie 3"]), questions: [] });
    expect(lookups).toHaveLength(3);
    expect(opOf(controller, "Ambig 1 S01E01.mkv").status).toBe("pending");

    // MusicBrainz failures leave the tags' name; they are tried again as well.
    failing = "Song 4";
    await arrive(controller, "Song 4.mp3");
    failing = undefined;
    expect((await arrive(controller, "Movie 5.mkv")).lookups.sort()).toEqual(["Movie 5", "Song 4"]);
  });

  it("searches again for files without a match, but not for skipped or cleared ones", async () => {
    const { controller } = await open();
    answer = () => null;
    await arrive(controller, "Nomatch 1.mkv", "Ambig 2.mkv", "Movie 3.mkv");
    await controller.clearMatch(idOf(controller, "Movie 3.mkv"));
    expect((await arrive(controller, "Movie 4.mkv")).lookups.sort()).toEqual(["Movie 4", "Nomatch 1"]);
    expect(questions).toEqual([]);
  });

  it("looks a music file up again when its tags changed, and keeps one that is gone", async () => {
    const { controller } = await open();
    await arrive(controller, "Song 1.mp3", "Song 2.mp3", "Movie 3.mkv");
    await writeFile(path.join(media, "Song 1.mp3"), "Song 7");
    await rm(path.join(media, "Movie 3.mkv"));
    expect((await arrive(controller, "Movie 4.mkv")).lookups.sort()).toEqual(["Movie 4", "Song 7"]);
    await rename(path.join(media, "Song 2.mp3"), path.join(media, "elsewhere.mp3"));
    await controller.setFileName(idOf(controller, "Movie 4.mkv"), "Mine");
    for (const name of ["Movie 5.mkv", "Movie 6.mkv"]) expect((await arrive(controller, name)).kind).toBe("done");
    expect(lookups).toEqual(["Movie 6"]);
    expect(nameOf(controller, "Movie 4.mkv")).toBe("Mine.mkv");
  });

  it("keeps the plan when the arrival's lookup is canceled, and tries it again with the next one", async () => {
    const { controller } = await open();
    await arrive(controller, "Ambig 1.mkv");
    await controller.setFileName(idOf(controller, "Ambig 1.mkv"), "Mine");
    answer = () => "cancel";
    expect((await arrive(controller, "Ambig 2.mkv")).kind).toBe("canceled");
    expect(controller.getState()).toMatchObject({ plan: "planned", busy: null });
    expect(nameOf(controller, "Ambig 1.mkv")).toBe("Mine.mkv");
    expect(opOf(controller, "Ambig 2.mkv")).toMatchObject({ status: "skipped", skipReason: "lookup_failed" });
    answer = () => 1;
    expect((await arrive(controller, "Movie 3.mkv")).questions).toEqual(["Ambig 2.mkv"]);
    expect(nameOf(controller, "Ambig 1.mkv")).toBe("Mine.mkv");
  });

  it("looks everything up again without a usable plan: settings changed, or renamed", async () => {
    const { controller, config } = await open();
    await arrive(controller, "Ambig 1.mkv");
    const settings = await config.load();
    await config.save({ ...settings, metadata: { ...settings.metadata, language: "de-DE" } });
    expect((await arrive(controller, "Ambig 2.mkv")).questions).toEqual(["Ambig 1.mkv", "Ambig 2.mkv"]);

    await controller.rename();
    expect((await arrive(controller, "Movie 5.mkv")).lookups).toHaveLength(3);
  });

  it("asks again when the user fetches", async () => {
    const { controller } = await open();
    await arrive(controller, "Ambig 1.mkv", "Movie 2.mkv");
    await controller.setFileName(idOf(controller, "Movie 2.mkv"), "Mine");
    lookups = [];
    questions = [];
    await controller.fetch();
    expect([lookups.length, questions.length]).toEqual([2, 1]);
    expect(nameOf(controller, "Movie 2.mkv")).toBe("Movie 2 (2001).mkv");
  });

  it("keeps the matches while the output folder is missing", async () => {
    const { controller, config } = await open();
    const out = path.join(dir, "out");
    await mkdir(out);
    const settings = await config.load();
    await config.save({ ...settings, output: { ...settings.output, movie: out } });
    await arrive(controller, "Ambig 1.mkv");
    await controller.setFileName(idOf(controller, "Ambig 1.mkv"), "Mine");
    await rm(out, { recursive: true });
    expect((await arrive(controller, "Ambig 2.mkv")).kind).toBe("error");
    expect(controller.getState()).toMatchObject({ plan: "none", operations: null });
    await mkdir(out);
    expect(await arrive(controller, "Movie 3.mkv")).toEqual({ kind: "done", lookups: ["Movie 3"], questions: [] });
    expect(opOf(controller, "Ambig 1.mkv").destination).toBe(path.join(out, "Mine.mkv"));
  });

  it("gives the plan one full fetch gives, whatever order the files arrive in", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    answer = (r) => [0, 1, 2, null][number(String(r.options[0]!.id) + r.options[0]!.title) % 4]!;
    for (let round = 0; round < 15; round++) {
      const settingsChange = (["skip", "auto_version", "overwrite"] as const)[round % 3]!;
      media = path.join(dir, `media-${round}`);
      const pool = Array.from({ length: 14 }, () => {
        const n = random(4);
        return [`Ambig ${n}.mkv`, `Twin ${n}.mkv`, `Nomatch ${n}.mkv`, `Ambig ${n} S01E0${1 + random(3)}.mkv`, `d${n}/Movie 1.mkv`, `Movie ${n}.mkv`, `Movie ${n}.en.srt`][random(7)]!;
      });
      const files = [...new Set(pool)];
      const subtitles = files.filter((f) => f.endsWith(".srt"));
      for (const f of subtitles) await touch(f);
      const videos = files.filter((f) => f.endsWith(".mkv"));
      const apps = [await open(), await open()];
      for (const { config } of apps) await config.save({ ...(await config.load()), conflictResolution: settingsChange });
      for (const v of videos) await touch(v);
      const [stepwise, whole] = apps.map((a) => a.controller) as [AppController, AppController];
      for (let i = 0; i < videos.length; ) {
        const take = 1 + random(3);
        await arrive(stepwise, ...videos.slice(i, i + take));
        i += take;
      }
      await whole.addPaths(videos.map((v) => path.join(media, v)));
      await whole.fetch();
      expect(stepwise.getState().operations, `round ${round}`).toEqual(whole.getState().operations);
    }
  });
});

describe("files added by the user", () => {
  async function add(controller: AppController, ...names: string[]) {
    await controller.addPaths(await Promise.all(names.map(touch)));
    lookups = [];
    questions = [];
  }
  async function fetch(controller: AppController) {
    lookups = [];
    questions = [];
    return { kind: (await controller.fetch()).kind, lookups, questions };
  }
  /** A fetched list with an answered question and a typed name. */
  async function fetched() {
    const { controller, config } = await open();
    await add(controller, "Ambig 1.mkv", "Movie 2.mkv");
    await fetch(controller);
    await controller.setFileName(idOf(controller, "Movie 2.mkv"), "Mine");
    return { controller, config };
  }
  const names = (controller: AppController) => (controller.getState().operations ?? []).map((op) => path.basename(op.destination));

  it("keeps the names, looks nothing up until the fetch, and then only the new files", async () => {
    const { controller } = await fetched();
    await add(controller, "Ambig 3.mkv", "Alpha 4.mkv");
    expect(controller.getState()).toMatchObject({ plan: "incomplete", status: { text: expect.stringContaining("Added 2 files") } });
    expect(names(controller)).toEqual(["Ambig 1 Alt 1 (2001).mkv", "Mine.mkv"]);
    expect(await controller.rename()).toEqual({ kind: "nothing" });
    expect(await controller.setFileName(idOf(controller, "Movie 2.mkv"), "Other")).toEqual({ kind: "unavailable" });
    expect(lookups).toEqual([]);

    const again = await fetch(controller);
    expect(again).toEqual({ kind: "done", lookups: expect.arrayContaining(["Alpha 4", "Ambig 3"]), questions: ["Ambig 3.mkv"] });
    expect(again.lookups).toHaveLength(2);
    expect(controller.getState().plan).toBe("planned");
    expect(names(controller)).toEqual(["Alpha 4 (2001).mkv", "Ambig 1 Alt 1 (2001).mkv", "Ambig 3 Alt 1 (2001).mkv", "Mine.mkv"]);

    // Nothing is new: the whole list is looked up afresh.
    expect(await fetch(controller)).toMatchObject({ questions: ["Ambig 1.mkv", "Ambig 3.mkv"] });
    expect(lookups).toHaveLength(4);
    expect(nameOf(controller, "Movie 2.mkv")).toBe("Movie 2 (2001).mkv");
  });

  it("shows the names during that fetch, and tries only the new files again after it was canceled", async () => {
    const { controller } = await fetched();
    await add(controller, "Ambig 3.mkv");
    let during: string[] = [];
    answer = () => {
      during = names(controller);
      return "cancel";
    };
    expect((await fetch(controller)).kind).toBe("canceled");
    expect(during).toEqual(["Ambig 1 Alt 1 (2001).mkv", "Mine.mkv"]);
    expect(nameOf(controller, "Movie 2.mkv")).toBe("Mine.mkv");
    answer = () => 1;
    expect(await fetch(controller)).toEqual({ kind: "done", lookups: ["Ambig 3"], questions: ["Ambig 3.mkv"] });
    expect(nameOf(controller, "Movie 2.mkv")).toBe("Mine.mkv");
  });

  it("adds nothing while a question is open, and drops a match search that is open", async () => {
    const { controller } = await fetched();
    const search = await controller.searchMatches(idOf(controller, "Ambig 1.mkv"), { mediaType: "movie", title: "Other 9" });
    if (search.kind !== "results") throw new Error(search.kind);
    await add(controller, "Ambig 3.mkv");
    expect(await controller.chooseMatch(search.searchId, 0, { applyToSimilar: false })).toEqual({ kind: "unavailable" });

    const late = await touch("Late 4.mkv");
    let added: Promise<{ added: number }> | undefined;
    answer = () => {
      added = controller.addPaths([late]);
      return 1;
    };
    await fetch(controller);
    expect(await added).toMatchObject({ added: 0 });
    expect(controller.getState()).toMatchObject({ plan: "planned", files: { length: 3 } });
  });

  it("gets the plan back when the new files are removed, and keeps it when others are", async () => {
    const { controller } = await fetched();
    const before = controller.getState().operations;
    await add(controller, "Alpha 3.mkv", "Zulu 4.mkv");
    await controller.removeFiles([idOf(controller, "Alpha 3.mkv")]);
    expect(controller.getState().plan).toBe("incomplete");
    await controller.removeFiles([idOf(controller, "Zulu 4.mkv")]);
    expect(controller.getState()).toMatchObject({ plan: "planned", operations: before });
    await controller.clearMatch(idOf(controller, "Ambig 1.mkv"));
    expect(opOf(controller, "Ambig 1.mkv").skipReason).toBe("match_cleared");

    await add(controller, "Alpha 3.mkv");
    await controller.removeFiles([idOf(controller, "Movie 2.mkv")]);
    expect(controller.getState()).toMatchObject({ plan: "incomplete", operations: [{ skipReason: "match_cleared" }] });
    expect(await fetch(controller)).toEqual({ kind: "done", lookups: ["Alpha 3"], questions: [] });
    await add(controller, "Alpha 4.mkv");
    await controller.removeFiles([idOf(controller, "Ambig 1.mkv"), idOf(controller, "Alpha 3.mkv")]);
    expect(controller.getState()).toMatchObject({ plan: "none", operations: null });
  });

  it("renames with a transfer mode chosen before the new files were removed", async () => {
    const { controller } = await fetched();
    await add(controller, "Alpha 3.mkv");
    await controller.setOptions({ transferMode: "copy" });
    await controller.removeFiles([idOf(controller, "Alpha 3.mkv")]);
    expect(await controller.rename()).toMatchObject({ kind: "done", transferMode: "copy", summary: { completed: 2 } });
    expect(existsSync(path.join(media, "Movie 2.mkv"))).toBe(true);
  });

  it("does not bring back a plan in another order than the list", async () => {
    const { controller } = await open();
    await add(controller, "Ambig 1.mkv", "Movie 2.mkv");
    await fetch(controller);
    await controller.setFileName(idOf(controller, "Ambig 1.mkv"), "Zulu 1");
    await controller.rename();
    await fetch(controller);
    expect(controller.getState().files.map((f) => f.name)).toEqual(["Zulu 1.mkv", "Movie 2 (2001).mkv"]);
    await add(controller, "Alpha 3.mkv");
    await controller.removeFiles([idOf(controller, "Alpha 3.mkv")]);
    expect(controller.getState()).toMatchObject({ plan: "none", operations: null });
  });

  it("starts over after a rename, a rename that stopped partway, or a new type or provider", async () => {
    const renamed = (await fetched()).controller;
    await renamed.rename();
    await add(renamed, "Movie 3.mkv");
    expect(renamed.getState()).toMatchObject({ plan: "none", operations: null });
    expect((await fetch(renamed)).lookups).toHaveLength(3);

    media = path.join(dir, "partway");
    const partway = (await fetched()).controller;
    partway.getState().operations![0]!.status = "completed";
    await add(partway, "Movie 3.mkv");
    expect(partway.getState()).toMatchObject({ plan: "none", operations: null });

    for (const option of [{ mediaType: "movie" }, { provider: "tmdb" }] as const) {
      media = path.join(dir, Object.keys(option)[0]!);
      const { controller } = await fetched();
      await add(controller, "Movie 3.mkv");
      await controller.setOptions(option);
      expect(controller.getState()).toMatchObject({ plan: "none", operations: null });
      expect((await fetch(controller)).lookups).toHaveLength(3);
    }
  });

  it("follows a new transfer mode and new settings while files wait for the fetch", async () => {
    const { controller, config } = await fetched();
    await add(controller, "Movie 3.mkv");
    await controller.setOptions({ transferMode: "copy" });
    const { settings } = await controller.getSettingsPayload();
    await controller.saveSettings({ ...settings, templates: { ...settings.templates, movie: "{title}" } });
    expect(controller.getState().plan).toBe("incomplete");
    expect(names(controller)).toEqual(["Ambig 1 Alt 1.mkv", "Mine.mkv"]);
    expect(await fetch(controller)).toEqual({ kind: "done", lookups: ["Movie 3"], questions: [] });
    expect(await controller.rename()).toMatchObject({ kind: "done", transferMode: "copy", summary: { completed: 2 } });

    // A change outside the app that affects lookups is noticed at the fetch.
    media = path.join(dir, "outside");
    controller.clearFiles();
    await add(controller, "Ambig 1.mkv");
    await fetch(controller);
    await add(controller, "Movie 3.mkv");
    const saved = await config.load();
    await config.save({ ...saved, metadata: { ...saved.metadata, language: "de-DE" } });
    expect((await fetch(controller)).questions).toEqual(["Ambig 1.mkv"]);
  });

  it("gives the plan one full fetch gives", async () => {
    let seed = 11;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    // One album for all songs: a pick for one song also answers for the others in its folder.
    answer = (r) => (r.kind === "track" ? 1 : [0, 1, 2, null][number(String(r.options[0]!.id) + r.options[0]!.title) % 4]!);
    // After a failed lookup; such a song is not tried again once it was corrected.
    const songNamedByTags = ({ matchedMetadata: m }: PlannedMediaFile) => m?.kind === "track" && m.id === "local";
    const plan = (controller: AppController) =>
      JSON.parse(JSON.stringify(controller.getState().operations, (key, value) => (key === "sequence" ? undefined : value))) as unknown;
    for (let round = 0; round < 20; round++) {
      media = path.join(dir, `media-${round}`);
      const pool = Array.from({ length: 16 }, () => {
        const n = random(4);
        return [`Ambig ${n}.mkv`, `Twin ${n}.mkv`, `Nomatch ${n}.mkv`, `Ambig ${n} S01E0${1 + random(3)}.mkv`, `d${n}/Movie 1.mkv`, `Movie ${n}.mkv`, `d${n}/Song ${random(5)}.mp3`][random(7)]!;
      });
      // On disk but not in the list: subtitles, and a name that is taken.
      for (const n of [0, 1, 2]) await touch(`Movie ${n}.en.srt`);
      if (random(2)) await touch("Twin (2001).mkv");
      const files = [...new Set(pool)];
      for (const f of files) await touch(f);
      const [steps, whole] = [await open(), await open()];
      for (const { config } of [steps, whole]) {
        await config.save({ ...(await config.load()), conflictResolution: (["skip", "auto_version", "overwrite"] as const)[round % 3]! });
      }
      const corrections: { file: string; name: string | null }[] = [];
      const correct = async (controller: AppController, { file, name }: (typeof corrections)[number]) => {
        const id = controller.getState().files.find((f) => f.path === file)!.id;
        if (name === null) await controller.clearMatch(id);
        else await controller.setFileName(id, name);
      };
      const c = steps.controller;
      for (let i = 0; i < files.length; ) {
        const take = 1 + random(4);
        await add(c, ...files.slice(i, i + take));
        i += take;
        if (random(3) === 0) {
          const extra = path.join(media, "extra", `Twin ${random(9)}.mkv`);
          await mkdir(path.dirname(extra), { recursive: true });
          await writeFile(extra, "");
          await c.addPaths([extra]);
          await c.removeFiles(c.getState().files.filter((f) => f.path === extra).map((f) => f.id));
        }
        // Failed lookups are tried again by the next fetch; a canceled one too.
        failing = i < files.length && random(3) === 0 ? "1" : undefined;
        await c.fetch();
        failing = undefined;
        const uncorrected = c.getState().files.filter((f, j) => {
          const { lookupError, mediaFile } = c.getState().operations![j]!;
          return !lookupError && mediaFile.matchedMetadata && !songNamedByTags(mediaFile) && !corrections.some((x) => x.file === f.path);
        });
        if (uncorrected.length > 0 && random(2)) {
          const correction = { file: uncorrected[random(uncorrected.length)]!.path, name: random(4) ? `Typed ${random(3)}` : null };
          corrections.push(correction);
          await correct(c, correction);
        }
      }
      await whole.controller.addPaths(files.map((f) => path.join(media, f)));
      await whole.controller.fetch();
      for (const correction of corrections) await correct(whole.controller, correction);
      expect(plan(c), `round ${round}`).toEqual(plan(whole.controller));
    }
  });
});
