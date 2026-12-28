/** AppController: saving settings after a fetch keeps the matches when only names and places change. */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppController, toEditableSettings, type SessionOverrides } from "../../src/main/controller";
import { FakeMusicProvider } from "../../src/e2e/fakes";
import { EVENTS, type EditableSettings, type SelectionRequest } from "../../src/shared/ipc";
import { KEYS_TOML } from "./helpers";

let dir: string;
let media: string;
let calls: { lookups: number; tags: number; questions: string[] };
let failing: string | undefined;

const number = (title: string) => Number(/\d+/.exec(title)?.[0] ?? 0);

/** "Ambig N" has three results, "Nomatch N" none, everything else one; "Twin N" files share a title. */
const movies: MovieProvider = {
  async searchMovie(title, year) {
    calls.lookups += 1;
    if (failing && title.includes(failing)) throw new Error("service down");
    if (title.startsWith("Nomatch")) return [];
    const id = number(title) * 10;
    const count = title.startsWith("Ambig") ? 3 : 1;
    return Array.from({ length: count }, (_, i) =>
      createMovie({ id: id + i, title: title.startsWith("Twin") ? "Twin" : `${title}${i ? ` Alt ${i}` : ""}`, originalTitle: title, year: year ?? 2001 }),
    );
  },
  async getMovie() {
    return undefined;
  },
};
const tv: TVProvider = {
  async searchShow(title) {
    calls.lookups += 1;
    const count = title.startsWith("Ambig") ? 3 : 1;
    return Array.from({ length: count }, (_, i) =>
      createTVShow({ id: number(title) * 10 + i, title: `${title}${i ? ` Alt ${i}` : ""}`, originalTitle: title, year: 2010 }),
    );
  },
  async getShow() {
    return undefined;
  },
  async getEpisode(showId, season, episode) {
    calls.lookups += 1;
    const show = createTVShow({ id: showId, title: `Series ${showId}`, originalTitle: "", year: 2010 });
    return season === 9 ? undefined : createEpisode({ show, season, episode, title: `Title ${episode}`, airDate: "2010-01-01" });
  },
};
/** Reads "artist|album|title|track" from the file itself, so changed tags are seen. */
const musicParser: MusicParser = {
  canRead: () => true,
  async parse(file) {
    calls.tags += 1;
    const text = existsSync(file) ? await readFile(file, "utf8") : "";
    const [artist, album, title, track] = text.split("|");
    return createParsedMusicInfo({
      rawFilename: path.basename(file),
      source: "tags",
      ...(title ? { artist, album, title, trackNumber: Number(track), genre: "Rock", albumArtist: "Various" } : {}),
    });
  },
};

const overrides = (): SessionOverrides => ({
  providers: { movieProvider: movies, tvProvider: tv, musicProvider: new FakeMusicProvider() },
  musicParser,
});

/** The same answer for the same file, every time: an option, or a skip. */
function answerFor(request: SelectionRequest): number | null {
  const n = number(request.filename) % 4;
  return n === 3 ? null : n;
}

async function open(configDir = path.join(dir, "config")) {
  await mkdir(configDir, { recursive: true });
  const file = path.join(configDir, "config.toml");
  if (!existsSync(file)) await writeFile(file, KEYS_TOML);
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  const controller: AppController = new AppController({
    config,
    platform: "darwin",
    sessionOverrides: overrides(),
    emit: (channel, payload) => {
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as SelectionRequest;
      calls.questions.push(request.filename);
      queueMicrotask(() => controller.answerSelection(request.id, answerFor(request)));
    },
  });
  await controller.init();
  return controller;
}

async function touch(rel: string, content = "") {
  const file = path.join(media, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

async function fetched(files: string[]) {
  for (const f of files) await touch(f, f.endsWith(".mp3") ? "Queen|Opera|Song|1" : "");
  const controller = await open();
  await controller.addPaths([media]);
  expect((await controller.fetch()).kind).toBe("done");
  calls = { lookups: 0, tags: 0, questions: [] };
  return controller;
}

async function save(controller: AppController, change: (s: EditableSettings) => void) {
  const edited = toEditableSettings(controller.currentSettings);
  change(edited);
  return controller.saveSettings(edited);
}

const opOf = (controller: AppController, name: string) => {
  const { files, operations } = controller.getState();
  return operations![files.findIndex((f) => f.name === name)]!;
};
const idOf = (controller: AppController, name: string) => controller.getState().files.find((f) => f.name === name)!.id;
const nameOf = (controller: AppController, name: string) => path.basename(opOf(controller, name).destination);

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-replan-"));
  media = path.join(dir, "media");
  await mkdir(media);
  calls = { lookups: 0, tags: 0, questions: [] };
  failing = undefined;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const NO_WORK = { lookups: 0, tags: 0, questions: [] };

describe("saving settings that only affect names and places", () => {
  it("shows the new names without a lookup, a tag read, or a second question", async () => {
    const c = await fetched(["Ambig 1 (2001).mkv", "Film 2 (2001).mkv", "Film 2 (2001).en.srt", "Song.mp3"]);
    expect(nameOf(c, "Ambig 1 (2001).mkv")).toBe("Ambig 1 Alt 1 (2001).mkv");
    expect(await save(c, (s) => {
      s.templates.movie = "{year} {title}";
      s.templates.music = "{title}";
    })).toEqual({ ok: true });

    expect(calls).toEqual(NO_WORK);
    expect(c.getState()).toMatchObject({ plan: "planned", busy: null, status: { text: "Settings saved. The list shows the new names.", tone: "success" } });
    expect(nameOf(c, "Ambig 1 (2001).mkv")).toBe("2001 Ambig 1 Alt 1.mkv");
    expect(nameOf(c, "Song.mp3")).toBe("Song.mp3");
    expect(opOf(c, "Film 2 (2001).mkv").associatedFiles.map((a) => path.basename(a.destination))).toEqual(["2001 Film 2.en.srt"]);

    // Opening Settings again finds the settings the plan was made with.
    await c.getSettingsPayload();
    expect(c.getState().plan).toBe("planned");
    expect(await c.rename()).toMatchObject({ kind: "done" });
    expect(await readdir(media)).toContain("2001 Ambig 1 Alt 1.mkv");
  });

  it("keeps chosen and cleared matches and typed names, now and later", async () => {
    const c = await fetched(["Film 1 (2001).mkv", "Film 2 (2001).mkv", "Film 3 (2001).mkv"]);
    const found = await c.searchMatches(idOf(c, "Film 2 (2001).mkv"), { mediaType: "movie", title: "Other 7" });
    if (found.kind !== "results") throw new Error(found.kind);
    await c.chooseMatch(found.searchId, 0, { applyToSimilar: false });
    await c.setFileName(idOf(c, "Film 1 (2001).mkv"), "My Own Name");
    await c.clearMatch(idOf(c, "Film 3 (2001).mkv"));
    const out = path.join(dir, "Movies");
    await mkdir(out);

    await save(c, (s) => {
      s.templates.movie = "{title}";
      s.output.movie = out;
    });
    expect(opOf(c, "Film 1 (2001).mkv").destination).toBe(path.join(out, "My Own Name.mkv"));
    expect(opOf(c, "Film 2 (2001).mkv").destination).toBe(path.join(out, "Other 7.mkv"));
    expect(opOf(c, "Film 3 (2001).mkv")).toMatchObject({ status: "skipped", skipReason: "match_cleared" });
    // Corrections still work on the new plan, with its template.
    await c.setFileName(idOf(c, "Film 1 (2001).mkv"), null);
    expect(nameOf(c, "Film 1 (2001).mkv")).toBe("Film 1.mkv");
  });

  it("never lets a typed name overwrite a file in the new output folder", async () => {
    const c = await fetched(["Film 1 (2001).mkv", "Film 1 (2001).en.srt", "Film 2 (2001).mkv"]);
    const id = idOf(c, "Film 1 (2001).mkv");
    await c.setFileName(id, "Taken");
    const out = path.join(dir, "Movies");
    await mkdir(out);
    await writeFile(path.join(out, "Taken.mkv"), "precious");

    await save(c, (s) => {
      s.output.movie = out;
      s.conflictResolution = "overwrite";
    });
    expect(opOf(c, "Film 1 (2001).mkv")).toMatchObject({
      status: "skipped",
      skipReason: "would_overwrite",
      errorMessage: "A file named “Taken.mkv” already exists. Choose another name.",
      associatedFiles: [],
    });
    // The typed name is still there to edit, and stays refused after another change.
    expect(await c.getEditableName(id)).toMatchObject({ kind: "ok", name: { name: "Taken", custom: true } });
    await c.clearMatch(idOf(c, "Film 2 (2001).mkv"));
    expect(opOf(c, "Film 1 (2001).mkv").status).toBe("skipped");
    expect(await c.setFileName(id, "Free")).toEqual({ kind: "applied" });
    await c.rename();
    expect((await readdir(out)).sort()).toEqual(["Free.en.srt", "Free.mkv", "Taken.mkv"]);
    expect(await readFile(path.join(out, "Taken.mkv"), "utf8")).toBe("precious");
  });

  it("reports an output folder that is missing as a fetch does, and keeps the matches until it is fixed", async () => {
    const c = await fetched(["Ambig 1 (2001).mkv"]);
    await c.setFileName(idOf(c, "Ambig 1 (2001).mkv"), "Typed");
    const missing = path.join(dir, "Unplugged");
    const result = await save(c, (s) => (s.output.movie = missing));
    expect(result).toEqual({ ok: true, planError: `The movie output folder doesn't exist (is the drive connected?): ${missing}` });
    expect(c.getState()).toMatchObject({ plan: "none", operations: null, status: { tone: "error" } });
    expect(await c.rename()).toEqual({ kind: "nothing" });
    expect(await c.setFileName(idOf(c, "Ambig 1 (2001).mkv"), "X")).toEqual({ kind: "unavailable" });

    // Opening Settings does not lose them; the drive comes back and Save is enough.
    await c.getSettingsPayload();
    await mkdir(missing);
    expect(await save(c, () => undefined)).toEqual({ ok: true });
    expect(calls).toEqual(NO_WORK);
    expect(opOf(c, "Ambig 1 (2001).mkv").destination).toBe(path.join(missing, "Typed.mkv"));
  });

  it("drops matches waiting for a folder when the type, the list, or a lookup setting changes", async () => {
    const drops: Array<(c: AppController) => unknown> = [
      (c) => c.setOptions({ mediaType: "movie" }),
      (c) => c.removeFiles([idOf(c, "Film 2 (2001).mkv")]),
      (c) => save(c, (s) => (s.metadata.language = "de-DE")),
    ];
    for (const [i, drop] of drops.entries()) {
      media = path.join(dir, `media${i}`);
      const c = await fetched(["Film 1 (2001).mkv", "Film 2 (2001).mkv"]);
      expect(await save(c, (s) => (s.output.movie = path.join(dir, "Missing")))).toHaveProperty("planError");
      await drop(c);
      await save(c, (s) => {
        s.output.movie = "";
        s.metadata.language = "en-US";
      });
      expect(c.getState().plan).toBe("none");
    }
  });

  it("keeps the matches when a template is refused", async () => {
    const c = await fetched(["Ambig 1 (2001).mkv"]);
    const before = c.getState().operations;
    expect(await save(c, (s) => (s.templates.movie = "{nope}"))).toMatchObject({ ok: false, errors: ["Fix the template errors before saving."] });
    expect(c.getState()).toMatchObject({ plan: "planned", operations: before });
    await save(c, (s) => (s.templates.movie = "{title}"));
    expect(nameOf(c, "Ambig 1 (2001).mkv")).toBe("Ambig 1 Alt 1.mkv");
    expect(calls).toEqual(NO_WORK);
  });
});

describe("saving settings that need a new fetch", () => {
  const FETCH_AGAIN = { plan: "none", operations: null, status: { text: "Settings saved. Fetch metadata again to apply them." } };

  it("drops the plan when a lookup setting changes, alone or with a template", async () => {
    const c = await fetched(["Film 1 (2001).mkv"]);
    await save(c, (s) => {
      s.templates.movie = "{title}";
      s.tv.episodeOrder = "dvd";
    });
    expect(c.getState()).toMatchObject(FETCH_AGAIN);
  });

  it("drops the plan when a lookup failed, so the next fetch tries it again", async () => {
    await touch("Film 1 (2001).mkv");
    await touch("Film 2 (2001).mkv");
    failing = "Film 2";
    const c = await open();
    await c.addPaths([media]);
    await c.fetch();
    await save(c, (s) => (s.templates.movie = "{title}"));
    expect(c.getState()).toMatchObject(FETCH_AGAIN);
  });

  it("drops the plan when a music file changed or vanished since its tags were read", async () => {
    const c = await fetched(["Song.mp3", "Film 1 (2001).mkv"]);
    await save(c, (s) => (s.templates.music = "{title}"));
    expect(c.getState().plan).toBe("planned");
    await touch("Song.mp3", "Queen|Opera|Gong|1"); // same size
    await save(c, (s) => (s.templates.music = "{artist} {title}"));
    expect(c.getState()).toMatchObject(FETCH_AGAIN);

    await c.fetch();
    expect(nameOf(c, "Song.mp3")).toBe("Queen Gong.mp3");
    await rm(path.join(media, "Song.mp3"));
    await save(c, (s) => (s.templates.music = "{title}"));
    expect(c.getState()).toMatchObject(FETCH_AGAIN);
  });

  it("does not touch a finished rename or a running task", async () => {
    const c = await fetched(["Film 1 (2001).mkv"]);
    const fetching = c.fetch();
    expect(await save(c, (s) => (s.templates.movie = "{title}"))).toEqual({ ok: false, errors: ["Wait for the current task to finish."] });
    await fetching;
    await c.rename();
    await save(c, (s) => (s.templates.movie = "{title}"));
    expect(c.getState()).toMatchObject({ plan: "renamed", status: { text: "Settings saved" } });
  });
});

describe("a plan made again after a settings change", () => {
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

  it.each(Array.from({ length: 24 }, (_, i) => i + 1))("is the plan a new fetch makes (library %i)", async (seed) => {
    const r = random(seed);
    const videos: string[] = [];
    for (let i = 0; i < 14; i++) {
      const n = i + 1;
      const folder = r.pick(["", "a/", "b/"]);
      const stem = r.pick([
        `Film ${n} (2001)`, `Ambig ${n} (2002)`, `Nomatch ${n}`, `Twin ${n} (2003)`, `Film ${r.int(4)} (2001) 720p`,
        `Series ${r.int(3)} S01E0${1 + r.int(5)}`, `Ambig Show ${r.int(5)} S01E01E02`, `Series 2 S09E01`,
      ]);
      const file = `${folder}${stem}${r.pick([".mkv", ".mp4"])}`;
      videos.push(file);
      await touch(file);
      for (const ext of [".en.srt", ".nfo", "-poster.jpg", ".srt"]) if (r.chance(0.3)) await touch(`${folder}${stem}${ext}`);
    }
    for (let i = 0; i < 4; i++) await touch(`m/Track ${i}.mp3`, r.chance(0.7) ? `Queen|Opera ${r.int(2)}|Song ${r.int(3)}|${i}` : "");
    // Files that are in the way of new names.
    for (const name of ["Film 1 (2001).mkv", "Twin (2003).mkv", "Film 2.mkv", "Film 3 (2001).en.srt"]) if (r.chance(0.5)) await touch(name);

    const outs = [path.join(dir, "out1"), path.join(dir, "out2")];
    for (const out of outs) await mkdir(out);
    await writeFile(path.join(outs[0]!, "Film 1 (2001).mkv"), "");
    await writeFile(path.join(outs[1]!, "Twin.mkv"), "");

    const c = await open();
    c.setOptions({ recursive: true });
    await c.addPaths([media]);
    const paths = c.getState().files.map((f) => f.path);
    expect((await c.fetch()).kind).toBe("done");

    for (let step = 0; step < 6; step++) {
      // The disk changes between the two plans, too.
      if (r.chance(0.4)) await rm(path.join(media, r.pick(videos)), { force: true });
      if (r.chance(0.4)) await touch(r.pick(videos).replace(/\.\w+$/, r.pick([".de.srt", ".nfo"])));
      if (r.chance(0.3)) await touch(r.pick(["Film 2 (2001).mkv", "Twin.mkv", "Twin (1).mkv"]));

      calls = { lookups: 0, tags: 0, questions: [] };
      const result = await save(c, (s) => {
        s.templates.movie = r.pick(["{title} ({year})", "{title}", "{year}/{title}", "{title}< [{quality}]>", "Same"]);
        s.templates.tv = r.pick(["{title} - S{season2}E{episode2} - {episode_title}", "{title}/{season2}x{episode2}", "{title}"]);
        s.templates.music = r.pick(["{artist}/{album}/{track2} - {title}", "{album_artist} {title}< {genre}>", "{title}"]);
        s.conflictResolution = r.pick(["skip", "overwrite", "auto_version"]);
        s.associatedFiles = { enabled: r.chance(0.8), subtitles: r.chance(0.8), nfo: r.chance(0.5), images: r.chance(0.5) };
        for (const kind of ["movie", "tv", "music"] as const) s.output[kind] = r.pick(["", "", ...outs, ...(r.chance(0.2) ? [path.join(dir, "missing")] : [])]);
        s.output.transferMode = r.pick(["move", "copy", "hardlink"]);
        s.coverArt.enabled = r.chance(0.5);
        s.writeMetadata.nfo = r.chance(0.5);
      });
      expect(calls).toEqual(NO_WORK);

      const fresh = await open();
      fresh.setOptions({ recursive: true });
      await fresh.addPaths(paths, { filterExplicitFiles: false });
      // A vanished file is not added again, but a refetch keeps its row: use the same list.
      (fresh as unknown as { files: unknown }).files = structuredClone(c.getState().files);
      const outcome = await fresh.fetch();
      if (outcome.kind === "error") expect(result).toEqual({ ok: true, planError: outcome.message });
      else expect(result).toEqual({ ok: true });
      const [mine, theirs] = [c.getState(), fresh.getState()];
      expect(mine.plan).toBe(theirs.plan);
      expect(JSON.parse(JSON.stringify(mine.operations))).toEqual(JSON.parse(JSON.stringify(theirs.operations)));
    }
  });
});
