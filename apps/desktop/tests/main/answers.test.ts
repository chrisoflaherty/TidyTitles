import path from "node:path";
import { utimes } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ProviderError,
  createAlbum,
  createArtist,
  createEpisode,
  createMovie,
  createTVShow,
  createTrack,
  fileIdentity,
  fingerprintOf,
  type Movie,
  type Track,
  type TVShow,
} from "@tidytitles/core";
import { AppController, toEditableSettings } from "../../src/main/controller";
import { EVENTS, type EventPayloads } from "../../src/shared/ipc";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

const ids = (title: string) => [...title].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_000, 7) * 10;

/** Titles whose lookup fails. */
let down: Set<string>;
/** Changes what every search returns, as a refreshed provider could. */
let overview: string;
let h: Harness;
let c: AppController;
/** File names asked about, in order. */
let asked: string[];
/** The answer to every question; "cancel" cancels the fetch there. */
let answer: (filename: string) => number | null | "cancel" | "skip all";

const check = (title: string) => {
  if (down.has(title)) throw new ProviderError("503 Service Unavailable");
};
const providers = {
  movieProvider: {
    searchMovie: async (title: string): Promise<Movie[]> => {
      check(title);
      return [1, 2, 3].map((k) =>
        createMovie({ id: ids(title) + k, title: `${title} v${k}`, originalTitle: title, year: 2000 + k, overview }),
      );
    },
    getMovie: async () => undefined,
  },
  tvProvider: {
    searchShow: async (title: string): Promise<TVShow[]> => {
      check(title);
      return [1, 2].map((k) => createTVShow({ id: ids(title) + k, title: `${title} v${k}`, originalTitle: title, year: 2000 }));
    },
    getShow: async () => undefined,
    getEpisode: async (id: number, season: number, episode: number) =>
      createEpisode({ show: createTVShow({ id, title: `Show ${id}`, originalTitle: "", year: 2000 }), season, episode, title: "T" }),
  },
  musicProvider: {
    searchRecording: async (title: string): Promise<Track[]> =>
      [1, 2].map((k) => {
        const artist = createArtist({ id: `a${k}`, name: `Band ${k}` });
        const album = createAlbum({ id: `al${k}`, title: `Album ${k}`, artist, year: 2000 });
        return createTrack({ id: `${title}${k}`, title, artist, album, trackNumber: k });
      }),
    searchRelease: async () => [],
    getRecording: async () => undefined,
    getRelease: async () => undefined,
  },
};

beforeEach(async () => {
  down = new Set();
  overview = "";
  asked = [];
  answer = () => 1;
  h = await createHarness(KEYS_TOML);
  c = new AppController({
    config: h.config,
    platform: "darwin",
    sessionOverrides: { providers },
    emit: (channel, payload) => {
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as EventPayloads[typeof EVENTS.selectionRequest];
      const result = answer(request.filename);
      setTimeout(() => {
        if (result === "cancel") return c.cancelFetch();
        if (result === "skip all") {
          asked.push(request.filename);
          return c.skipRemainingSelections(request.id);
        }
        asked.push(request.filename);
        c.answerSelection(request.id, result);
      });
    },
  });
  await c.init();
});
afterEach(() => h.cleanup());

const FILMS = ["Alpha.2001.mkv", "Bravo.2001.mkv", "Carol.2001.mkv", "Delta.2001.mkv"];
async function add(...names: string[]) {
  for (const name of names) await h.touch(name);
  await c.addPaths([h.media]);
}
/** The file names a fetch asks about. */
async function fetchAsks(): Promise<string[]> {
  asked = [];
  await c.fetch();
  return asked;
}
const idOf = (name: string) => c.getState().files.find((f) => f.name === name)!.id;
const newNames = () => c.getState().operations!.map((op) => path.basename(op.destination));
const status = () => c.getState().status.text;

describe("AppController: answers after an interruption", () => {
  it("uses earlier answers after Skip All Remaining, and does not remember the questions it skipped", async () => {
    await add(...FILMS, "Echo.2001.mkv");
    answer = (name) => (name === "Carol.2001.mkv" ? "cancel" : 1);
    expect(await fetchAsks()).toEqual(FILMS.slice(0, 2));

    // Echo fails, so the list stays unfinished.
    down.add("Echo");
    answer = () => "skip all";
    expect(await fetchAsks()).toEqual(["Bravo.2001.mkv"]);
    expect(c.getState().operations!.map((op) => op.status)).toEqual(["pending", "skipped", "skipped", "skipped", "skipped"]);
    expect(newNames()[0]).toBe("Alpha v2 (2002).mkv");

    // Only Alpha's answer and the skip of Bravo were the user's own.
    answer = () => 1;
    expect(await fetchAsks()).toEqual(["Carol.2001.mkv", "Delta.2001.mkv"]);
  });

  it("asks everything again when a finished list is fetched again", async () => {
    await add(...FILMS);
    expect(await fetchAsks()).toEqual(FILMS);
    expect(await fetchAsks()).toEqual(FILMS);
    await c.rename();
    expect(await fetchAsks()).toHaveLength(4);
  });

  it("goes on after a cancel, asking the last answered question again", async () => {
    await add(...FILMS);
    answer = (name) => (name === "Delta.2001.mkv" ? "cancel" : name === "Carol.2001.mkv" ? 2 : 1);
    expect(await fetchAsks()).toEqual(FILMS.slice(0, 3));
    expect(status()).toBe("Fetch canceled. 2 earlier answers kept; clear the list to be asked again");

    answer = () => 1;
    expect(await fetchAsks()).toEqual(FILMS.slice(2));
    expect(newNames()).toEqual(["Alpha v2 (2002).mkv", "Bravo v2 (2002).mkv", "Carol v2 (2002).mkv", "Delta v2 (2002).mkv"]);
    expect(status()).toBe("4 files ready to rename. 2 earlier answers used; fetch again to be asked again");
    // As it says.
    expect(await fetchAsks()).toEqual(FILMS);
    expect(status()).toBe("4 files ready to rename");
  });

  it("asks only new questions after some lookups failed, skips included", async () => {
    await add(...FILMS);
    down.add("Bravo");
    answer = (name) => (name === "Carol.2001.mkv" ? null : 1);
    expect(await fetchAsks()).toEqual(["Alpha.2001.mkv", "Carol.2001.mkv", "Delta.2001.mkv"]);
    // Still failing: the way to be asked again is another one.
    expect(await fetchAsks()).toEqual([]);
    expect(status()).toBe("2 files ready to rename, 2 skipped. 3 earlier answers used; clear the list to be asked again");
    down.clear();
    expect(await fetchAsks()).toEqual(["Bravo.2001.mkv"]);
    expect(c.getState().operations![2]).toMatchObject({ status: "skipped", skipReason: "no_match" });
  });

  it("keeps answers through a changed type, API key, or list, until the rename", async () => {
    await add(...FILMS, "Show.S01E01.mkv", "Show.S01E02.mkv", "Song.mp3");
    expect(await fetchAsks()).toHaveLength(6);
    const names = newNames();

    c.setOptions({ mediaType: "tv" });
    c.setOptions({ mediaType: "auto" });
    expect(await fetchAsks()).toEqual([]);
    const settings = toEditableSettings(c.currentSettings);
    settings.api.tmdbApiKey = "another key";
    expect((await c.saveSettings(settings)).ok).toBe(true);
    expect(await fetchAsks()).toEqual([]);
    expect(newNames()).toEqual(names);

    await add("Echo.2001.mkv");
    expect(await fetchAsks()).toEqual(["Echo.2001.mkv"]);

    await c.rename();
    await c.undo();
    expect(await fetchAsks()).toHaveLength(7);
  });

  it("asks again when the language, the episode order, or any candidate differs", async () => {
    await add(...FILMS.slice(0, 2));
    await fetchAsks();
    const settings = toEditableSettings(c.currentSettings);
    settings.metadata.language = "de-DE";
    await c.saveSettings(settings);
    expect(await fetchAsks()).toHaveLength(2);
    settings.tv.episodeOrder = "dvd";
    await c.saveSettings(settings);
    expect(await fetchAsks()).toHaveLength(2);
    c.setOptions({ mediaType: "movie" });
    overview = "changed";
    expect(await fetchAsks()).toHaveLength(2);
  });

  it("asks again about files that were removed or cleared from the list", async () => {
    await add(...FILMS);
    await fetchAsks();
    c.removeFiles([idOf("Bravo.2001.mkv")]);
    await c.addPaths([h.media]);
    expect(await fetchAsks()).toEqual(["Bravo.2001.mkv"]);
    c.clearFiles();
    await c.addPaths([h.media]);
    expect(await fetchAsks()).toEqual(FILMS);
  });

  it("forgets the answer behind a match that was changed or cleared", async () => {
    await add(...FILMS, "Show.S01E01.mkv", "Show.S01E02.mkv", "Song.mp3");
    await fetchAsks();
    const change = async (name: string, mediaType: "movie" | "tv_episode" | "music", title: string) => {
      const search = await c.searchMatches(idOf(name), { mediaType, title, ...(mediaType === "tv_episode" ? { season: 1, episode: 2 } : {}) });
      if (search.kind !== "results") throw new Error(search.kind);
      expect((await c.chooseMatch(search.searchId, 0, { applyToSimilar: false })).kind).toBe("applied");
    };
    await change("Alpha.2001.mkv", "movie", "Alpha");
    // Not the episode that was asked about.
    await change("Show.S01E02.mkv", "tv_episode", "Show");
    await change("Song.mp3", "music", "Song");
    await c.clearMatch(idOf("Bravo.2001.mkv"));
    c.setOptions({ mediaType: "tv" });
    c.setOptions({ mediaType: "auto" });
    expect(await fetchAsks()).toEqual(["Alpha.2001.mkv", "Bravo.2001.mkv", "Show.S01E01.mkv", "Song.mp3"]);
  });

  it("never uses an answer to rename a file from a watch folder", async () => {
    // A chosen movie is marked as the user's choice; a chosen song looks like any single result.
    await add("Alpha.2001.mkv", "Song.mp3");
    expect(await fetchAsks()).toHaveLength(2);
    const files = [await h.touch("in/Alpha.2001.mkv"), await h.touch("in/Song.mp3")];
    const old = new Date(Date.now() - 60_000);
    for (const file of files) await utimes(file, old, old);
    const settings = toEditableSettings(c.currentSettings);
    settings.watch = { ...settings.watch, enabled: true, mode: "automatic", folders: [path.join(h.media, "in")] };
    await c.saveSettings(settings);
    await c.getSettingsPayload();
    const ready = files.map((file) => ({ path: file, identity: fileIdentity(fingerprintOf(file)!) }));
    const result = await c.runWatchBatch(ready);
    expect(result!.outcomes).toMatchObject(files.map((file) => ({ path: file, result: "review", reason: "several_matches" })));
  });
});
