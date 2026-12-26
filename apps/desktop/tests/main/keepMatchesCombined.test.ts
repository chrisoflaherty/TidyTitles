/**
 * Files added for review together with background tag checks and early
 * names: whatever order files arrive in, and whatever is still running when
 * they do, the plan ends up as one full fetch would make it.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConfigService, createAlbum, createArtist, createEpisode, createMovie, createParsedMusicInfo, createTVShow, createTrack,
  type MusicParser, type MusicProvider, type SelectableOption,
} from "@tidytitles/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppController, type SessionOverrides } from "../../src/main/controller";
import { EVENTS, type EarlyNamesEvent, type SelectionRequest } from "../../src/shared/ipc";
import { KEYS_TOML } from "./helpers";

const ROUNDS = Number(process.env.KEEP_ROUNDS ?? 15);
const number = (text: string) => Number(/\d+/.exec(text)?.[0] ?? 0);

let dir: string;
let failing: RegExp | undefined;
let lookups: string[];
let musicDelay: () => number;
/** When set, movie lookups wait for it. */
let hold: Promise<void> | undefined;

const look = (what: string) => {
  lookups.push(what);
  if (failing?.test(what)) throw new Error("service down");
};
const count = (title: string) => (title.startsWith("Ambig") ? 3 : title.startsWith("Nomatch") ? 0 : 1);
const alt = (title: string, i: number) => (title.startsWith("Twin") ? "Twin" : `${title}${i ? ` Alt ${i}` : ""}`);
const artist = createArtist({ id: "queen", name: "Queen" });
const album = (title: string) => createAlbum({ id: title, title, artist, year: 1975 });
const track = (title: string, on: string) => createTrack({ id: `${title}-${on}`, title, artist, album: album(on), trackNumber: number(title) });

const musicProvider: MusicProvider & { getReleaseTracks(id: string): Promise<ReturnType<typeof track>[]> } = {
  async searchRecording(title, _artist, on) {
    await new Promise((resolve) => setTimeout(resolve, musicDelay()));
    look(`music ${title}`);
    // Without an album tag, the album is a question.
    return on ? (number(title) % 3 ? [track(title, on)] : []) : ["Opera", "Hits"].map((a) => track(title, a));
  },
  async searchRelease(title) {
    look(`music ${title}`);
    return [album(title)];
  },
  async getReleaseTracks(id) {
    look(`music ${id}`);
    return [1, 4, 7].map((n) => track(`Song ${n}`, id));
  },
  getRecording: async () => undefined,
  getRelease: async () => undefined,
};
/** "Song N.mp3" in a folder "Full…" has complete tags, elsewhere no album. */
const musicParser: MusicParser = {
  canRead: () => true,
  parse: async (file) => {
    const title = path.basename(file, ".mp3");
    const folder = path.basename(path.dirname(file));
    return createParsedMusicInfo({
      rawFilename: path.basename(file), source: "tags", title, artist: "Queen",
      ...(folder.startsWith("Full") ? { album: folder, year: 1975, trackNumber: number(title) } : {}),
    });
  },
};
const overrides: SessionOverrides = {
  musicParser,
  providers: {
    musicProvider,
    movieProvider: {
      async searchMovie(title) {
        await hold;
        look(title);
        return Array.from({ length: count(title) }, (_, i) => createMovie({ id: number(title) * 10 + i, title: alt(title, i), originalTitle: title, year: 2001 }));
      },
      getMovie: async () => undefined,
    },
    tvProvider: {
      async searchShow(title) {
        look(title);
        return Array.from({ length: count(title) }, (_, i) => createTVShow({ id: number(title) * 10 + i, title: alt(title, i), originalTitle: title, year: 2010 }));
      },
      getShow: async () => undefined,
      async getEpisode(showId, season, episode) {
        look(`Ambig episode ${episode}`);
        const show = createTVShow({ id: showId, title: `Series ${showId}`, originalTitle: "", year: 2010 });
        return episode === 3 ? undefined : createEpisode({ show, season, episode, title: `Title ${episode}`, airDate: "2010-01-01" });
      },
    },
  },
};

/** The same answer to the same question, whoever asks it and in which order. */
const pick = (options: readonly SelectableOption[]): number | null =>
  options[0]!.kind === "track" ? 1 : [0, 1, 2, null][number(String(options[0]!.id) + options[0]!.title) % 4]!;

async function open(conflict: "skip" | "auto_version" | "overwrite" = "skip") {
  const configDir = await mkdtemp(path.join(dir, "config-"));
  await writeFile(path.join(configDir, "config.toml"), KEYS_TOML);
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  await config.save({ ...(await config.load()), conflictResolution: conflict });
  const early: number[] = [];
  const controller: AppController = new AppController({
    config,
    platform: "darwin",
    sessionOverrides: overrides,
    emit: (channel, payload) => {
      if (channel === EVENTS.earlyNames) early.push(...(payload as EarlyNamesEvent).names.map((n) => n.id));
      if (channel !== EVENTS.selectionRequest) return;
      const request = payload as SelectionRequest;
      queueMicrotask(() => controller.answerSelection(request.id, pick(request.options)));
    },
  });
  await controller.init();
  return { controller, early };
}

async function touch(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  if (!existsSync(file)) await writeFile(file, "");
}
async function arrive(controller: AppController, files: string[]) {
  await Promise.all(files.map(touch));
  await controller.addPaths(files);
  return (await controller.fetch({ keepMatches: true })).kind;
}
const checking = (c: AppController) =>
  c.getState().operations!.filter((op) => op.mediaFile.matchedMetadata?.verificationStatus === "checking").length;
const checked = (c: AppController) => vi.waitFor(() => expect(checking(c)).toBe(0), { timeout: 5_000, interval: 5 });
const idOf = (c: AppController, file: string) => c.getState().files.find((f) => f.path === file)!.id;
const statusOf = (c: AppController, file: string) =>
  c.getState().operations!.find((op) => op.mediaFile.path === file)!.mediaFile.matchedMetadata?.verificationStatus;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-keep-"));
  failing = undefined;
  hold = undefined;
  lookups = [];
  musicDelay = () => 0;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("files added for review, with everything else", () => {
  it("shows early names only for the files it looks up", async () => {
    const { controller, early } = await open();
    const at = (name: string) => path.join(dir, name);
    await arrive(controller, [at("Movie 1.mkv"), at("Movie 5.mkv")]);
    early.length = 0;
    let release!: () => void;
    // The TV file is found at once; the movie holds the fetch open.
    hold = new Promise((resolve) => (release = resolve));
    const arriving = arrive(controller, [at("Movie 3.mkv"), at("Show 4 S01E01.mkv")]);
    await vi.waitFor(() => expect(early).toHaveLength(1));
    release();
    await arriving;
    expect(early).toEqual([idOf(controller, at("Show 4 S01E01.mkv"))]);
  });

  it("goes on with tag checks the next file interrupted, and repeats ones that failed", async () => {
    const { controller } = await open();
    const at = (n: number) => path.join(dir, `Full ${n}`, `Song ${n}.mp3`);
    musicDelay = () => 30;
    await arrive(controller, [at(1), at(2)]);
    expect(checking(controller)).toBe(2);
    await controller.setFileName(idOf(controller, at(1)), "Mine");
    await arrive(controller, [path.join(dir, "Movie 1.mkv")]);
    await checked(controller);
    expect([statusOf(controller, at(1)), statusOf(controller, at(2))]).toEqual(["verified", "verified"]);
    expect(path.basename(controller.getState().operations!.find((op) => op.source === at(1))!.destination)).toBe("Mine.mp3");

    failing = /music/;
    await arrive(controller, [at(4)]);
    await checked(controller);
    expect(statusOf(controller, at(4))).toBe("unverified");
    failing = undefined;
    lookups = [];
    await arrive(controller, [path.join(dir, "Movie 2.mkv")]);
    await checked(controller);
    expect(statusOf(controller, at(4))).toBe("verified");
    expect(lookups.sort()).toEqual(["Movie 2", "music Song 4"]);
  });

  it("gives the plan one full fetch gives, in random order", async () => {
    let seed = Number(process.env.KEEP_SEED ?? 11);
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let interrupted = 0;
    let edited = 0;
    let retried = 0;
    let taken = 0;
    musicDelay = () => random(4);
    for (let round = 0; round < ROUNDS; round++) {
      const media = path.join(dir, `media-${round}`);
      const conflict = (["skip", "auto_version", "overwrite"] as const)[round % 3]!;
      const files = [...new Set(Array.from({ length: 6 + random(16) }, () => {
        const n = random(5);
        return path.join(media, [
          `Ambig ${n}.mkv`, `Twin ${n}.mkv`, `Nomatch ${n}.mkv`, `Ambig ${n} S01E0${1 + random(3)}.mkv`, `d${n}/Movie 1.mkv`,
          `Movie ${n}.mkv`, `Full ${n % 2}/Song ${1 + random(9)}.mp3`, `Full ${n % 2}/Song ${1 + random(9)}.mp3`, `m${n % 2}/Song ${n}.mp3`,
        ][random(9)]!);
      }))];
      for (const f of files) {
        await touch(f);
        if (random(4) === 0) await touch(f.replace(/\.\w+$/, ".en.srt"));
      }
      const stepwise = (await open(conflict)).controller;
      const flaky = round % 2 === 1;
      // Another file with a name of the list's, there from the start and gone at the end.
      const extra = path.join(media, "Twin 0 720p.mkv");
      await touch(extra);
      await stepwise.addPaths([extra]);
      await stepwise.fetch();
      const edits: ((c: AppController) => Promise<unknown>)[] = [];
      for (let i = 0; i < files.length; ) {
        const batch = files.slice(i, (i += 1 + random(4)));
        // The last arrival always finds the services up.
        failing = flaky && i < files.length && random(3) === 0 ? [/music/, /Ambig/, /Movie/][random(3)] : undefined;
        if (failing) retried += 1;
        if (stepwise.getState().operations && checking(stepwise) > 0) interrupted += 1;
        if (random(2)) expect(await arrive(stepwise, batch)).toBe("done");
        else {
          // Added by the user, who takes a file off the list before the fetch.
          await stepwise.addPaths(batch);
          if (stepwise.getState().files.some((f) => f.path === extra)) await stepwise.removeFiles([idOf(stepwise, extra)]);
          const removed = stepwise.getState();
          if (removed.plan === "incomplete") {
            taken += 1;
            expect(removed.operations!.map((op) => op.source)).not.toContain(extra);
          }
          expect((await stepwise.fetch()).kind).toBe("done");
        }
        const target = batch[random(batch.length)]!;
        // A corrected file is not retried, so only correct what is settled.
        const settled = !flaky && (random(2) === 0 || target.endsWith(".mkv"));
        if (settled && random(2) === 0) {
          const edit = random(4) === 0
            ? (c: AppController) => c.clearMatch(idOf(c, target))
            : (c: AppController) => c.setFileName(idOf(c, target), `Typed ${n(target)}`);
          edits.push(edit);
          await edit(stepwise);
          edited += 1;
        }
      }
      if (stepwise.getState().files.some((f) => f.path === extra)) await stepwise.removeFiles([idOf(stepwise, extra)]);
      const whole = (await open(conflict)).controller;
      await whole.addPaths(files);
      await whole.fetch();
      for (const edit of edits) await edit(whole);
      await Promise.all([checked(stepwise), checked(whole)]);
      expect(stepwise.getState().operations, `round ${round}`).toEqual(whole.getState().operations);
    }
    if (process.env.KEEP_ROUNDS) process.stderr.write(`${JSON.stringify({ ROUNDS, interrupted, edited, retried, taken })}\n`);
    expect(Math.min(interrupted, edited, retried, taken)).toBeGreaterThan(0);

    /** Typed names collide now and then. */
    function n(file: string) {
      return number(path.basename(file));
    }
  }, 300_000);
});
