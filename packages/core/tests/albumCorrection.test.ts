/** Giving the album of a chosen track to the other tracks in its folder. */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProviderError } from "../src/errors";
import { PlanCorrector } from "../src/matchCorrection";
import type { ParsedMusicInfo, Track } from "../src/models";
import { MusicBrainzClient } from "../src/providers/musicbrainz";
import { RenameService } from "../src/renameService";
import { FakeMusicParser, touch } from "./fakes";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-album-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** One track of a fake release. */
interface Song {
  id: string;
  title: string;
  artist: string;
}
interface Release {
  id: string;
  title: string;
  date: string;
  artist: string;
  discs: Song[][];
}

const credit = (name: string) => [{ artist: { id: `id-${name}`, name } }];

/** MusicBrainz's own response shapes: a search lists `track`, a release lookup `tracks`. */
function musicBrainz(releases: Release[], respond?: (url: URL) => Promise<Response> | undefined) {
  const requests: string[] = [];
  const recording = (song: Song) => ({ id: song.id, title: song.title, length: 1000, "artist-credit": credit(song.artist) });
  const fetch = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    requests.push(url.pathname.replace("/ws/2", ""));
    const special = respond?.(url);
    if (special) return special;
    const release = releases.find((r) => url.pathname.endsWith(`/release/${r.id}`));
    if (release) {
      return Response.json({
        id: release.id,
        title: release.title,
        date: release.date,
        "artist-credit": credit(release.artist),
        media: release.discs.map((disc, d) => ({
          position: d + 1,
          "track-count": disc.length,
          tracks: disc.map((song, i) => ({ id: `t-${song.id}`, position: i + 1, title: song.title, recording: recording(song) })),
        })),
      });
    }
    const title = /recording:"([^"]*)"/.exec(url.searchParams.get("query") ?? "")?.[1];
    return Response.json({
      recordings: releases.flatMap((r) =>
        r.discs.flatMap((disc, d) =>
          disc.flatMap((song, i) =>
            song.title === title
              ? [
                  {
                    ...recording(song),
                    releases: [
                      {
                        id: r.id,
                        title: r.title,
                        date: r.date,
                        "track-count": r.discs.flat().length,
                        media: [{ position: d + 1, track: [{ id: `t-${song.id}`, number: String(i + 1), title: song.title }] }],
                      },
                    ],
                  },
                ]
              : [],
          ),
        ),
      ),
    });
  };
  return { requests, provider: new MusicBrainzClient({ fetch: fetch as typeof globalThis.fetch, rateLimitDelayMs: 0 }) };
}

const album = (id: string, title: string, titles: string[], artist = "Band"): Release => ({
  id,
  title,
  date: "1999-01-01",
  artist,
  discs: [titles.map((t, i) => ({ id: `${id}-${i + 1}`, title: t, artist }))],
});

async function plan(
  tags: Record<string, Partial<ParsedMusicInfo>>,
  provider: MusicBrainzClient,
  options: { conflictStrategy?: "skip" | "auto_version" } = {},
  root = dir,
) {
  const files = await Promise.all(Object.keys(tags).map((name) => touch(root, name)));
  const parser = new FakeMusicParser(Object.fromEntries(Object.entries(tags).map(([name, t]) => [path.basename(name), t])));
  const service = new RenameService({ musicParser: parser, musicProvider: provider, ...options });
  return new PlanCorrector(service, await service.processFiles(files));
}

/** Search for the file at `index` as the dialog does, and take the result that `wanted` accepts. */
async function pick(corrector: PlanCorrector, index: number, wanted: (track: Track) => boolean) {
  const { query, options } = await corrector.search(corrector.query(index));
  return { query, option: options.find((o) => o.kind === "track" && wanted(o)) as Track };
}

const SONGS = ["One", "Two", "Three", "Four"];
const tag = (title: string, n: number, more: Partial<ParsedMusicInfo> = {}) => ({ title, artist: "Band", trackNumber: n, ...more });
const folder = () => Object.fromEntries(SONGS.map((title, i) => [`${title}.mp3`, tag(title, i + 1)]));
const albums = (corrector: PlanCorrector) =>
  corrector.operations.map((op) => (op.mediaFile.matchedMetadata as Track | undefined)?.album?.id);

describe("applyToSimilar for a track", () => {
  it("gives the album to the folder with one request, and does nothing unless asked", async () => {
    const { provider, requests } = musicBrainz([album("live", "Live", SONGS), album("studio", "Studio", SONGS)]);
    const corrector = await plan(folder(), provider);
    const { query, option } = await pick(corrector, 0, (t) => t.album?.id === "studio");
    expect(corrector.albumFiles(0, option)).toEqual([1, 2, 3]);

    requests.length = 0;
    expect(await corrector.chooseMatch(0, query, option)).toMatchObject({ changed: [0], unmatched: [] });
    expect(albums(corrector)).toEqual(["studio", "live", "live", "live"]);
    expect(requests).toEqual([]);

    expect(await corrector.chooseMatch(0, query, option, { applyToSimilar: true })).toMatchObject({
      changed: [0, 1, 2, 3],
      unmatched: [],
    });
    expect(albums(corrector)).toEqual(["studio", "studio", "studio", "studio"]);
    expect(requests).toEqual(["/release/studio"]);
    expect(corrector.operations.map((op) => path.basename(op.destination))).toEqual(
      SONGS.map((title, i) => `0${i + 1} - ${title}.mp3`),
    );
  });

  it("leaves corrected and named files, other folders, and other albums' files alone", async () => {
    const { provider } = musicBrainz([album("live", "Live", SONGS), album("studio", "Studio", SONGS)]);
    const corrector = await plan(
      {
        ...folder(),
        "CD2/two.mp3": tag("Two", 2),
        "tagged live.mp3": tag("Three", 3, { album: "Live" }),
        "tagged studio.mp3": tag("Four", 4, { album: "STUDIO!" }),
      },
      provider,
    );
    await corrector.clearMatch(1);
    await corrector.setName(2, "Mine");
    const { query, option } = await pick(corrector, 0, (t) => t.album?.id === "studio");
    expect(corrector.albumFiles(0, option)).toEqual([3, 6]);
    const before = [...corrector.operations];
    await corrector.chooseMatch(0, query, option, { applyToSimilar: true });
    for (const i of [1, 2, 4, 5]) expect(corrector.operations[i]).toEqual(before[i]);
  });

  it("leaves a track alone that the album lacks or has twice, unless its number tells", async () => {
    const studio = album("studio", "Studio", ["One", "Intro", "Intro", "Two"]);
    const { provider } = musicBrainz([studio]);
    const corrector = await plan(
      {
        "a.mp3": tag("One", 1),
        "b.mp3": tag("Intro", 3),
        "c.mp3": { title: "Intro", artist: "Band" },
        "d.mp3": tag("Bonus", 5),
        "e.mp3": tag("Two", 4, { artist: "Someone Else" }),
      },
      provider,
    );
    const { query, option } = await pick(corrector, 0, () => true);
    const before = [...corrector.operations];
    const result = await corrector.chooseMatch(0, query, option, { applyToSimilar: true });
    expect(result).toMatchObject({ changed: [0, 1], unmatched: [2, 3, 4] });
    expect(corrector.operations[1]!.mediaFile.matchedMetadata).toMatchObject({ id: "studio-3" });
    for (const i of [2, 3, 4]) expect(corrector.operations[i]!.mediaFile).toEqual(before[i]!.mediaFile);
  });

  it("changes nothing when the lookup fails or is canceled", async () => {
    let respond: () => Promise<Response> = async () => new Response("", { status: 500 });
    const { provider } = musicBrainz([album("studio", "Studio", SONGS)], (url) =>
      url.pathname.includes("/release/") ? respond() : undefined,
    );
    const corrector = await plan(folder(), provider);
    const { query, option } = await pick(corrector, 0, () => true);
    const before = structuredClone(corrector.operations);

    await expect(corrector.chooseMatch(0, query, option, { applyToSimilar: true })).rejects.toThrow(ProviderError);
    expect(corrector.operations).toEqual(before);

    respond = () => new Promise(() => {});
    const abort = new AbortController();
    const running = corrector.chooseMatch(0, query, option, { applyToSimilar: true, signal: abort.signal });
    abort.abort();
    await expect(running).rejects.toThrow();
    expect(corrector.operations).toEqual(before);
  });

  it("gives the same plan as correcting each track by itself (random folders)", async () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const rounds = 60;
    let changed = 0;
    for (let round = 0; round < rounds; round++) {
      // Two editions with the same songs: several discs, guests, and some titles twice.
      const compilation = random(3) === 0;
      const discs = Array.from({ length: 1 + random(3) }, (_, d) =>
        Array.from({ length: 1 + random(8) }, (_, i) => ({
          title: random(6) === 0 ? "Intro" : `Song ${d}x${i}`,
          artist: compilation ? `Guest ${random(3)}` : "Band",
        })),
      );
      const release = (id: string): Release => ({
        id,
        title: `Album ${id}`,
        date: "2001-02-03",
        artist: compilation ? "Various Artists" : "Band",
        discs: discs.map((disc, d) => disc.map((song, i) => ({ ...song, id: `${id}-${d}-${i}` }))),
      });
      const { provider } = musicBrainz([release("wrong"), release("right")]);

      const tags: Record<string, Partial<ParsedMusicInfo>> = {};
      const recordingOf: (string | undefined)[] = [];
      const add = (t: Partial<ParsedMusicInfo>, recording?: string) => {
        const k = recordingOf.push(recording);
        tags[`${random(8) === 0 ? "CD2/" : ""}${k}.${random(2) ? "mp3" : "flac"}`] = t;
      };
      discs.forEach((disc, d) =>
        disc.forEach((song, i) => {
          for (let copy = random(8) === 0 ? 2 : 1; copy > 0; copy--) {
            add(
              {
                ...song,
                ...(random(5) ? { trackNumber: i + 1 } : {}),
                ...(random(2) ? { discNumber: d + 1 } : {}),
                ...(random(4) ? {} : { album: random(2) ? "album RIGHT" : "Album wrong" }),
              },
              `right-${d}-${i}`,
            );
          }
        }),
      );
      add({ title: "Not On It", artist: "Band", trackNumber: 9 });

      const options = { conflictStrategy: random(2) ? ("skip" as const) : ("auto_version" as const) };
      const root = path.join(dir, String(round));
      const together = await plan(tags, provider, options, root);
      const single = await plan(tags, provider, options, root);
      const touched = random(recordingOf.length);
      for (const c of [together, single]) await c.setName(touched, "Typed by hand");

      const first = await pick(together, 0, (t) => t.id === recordingOf[0]);
      const others = together.albumFiles(0, first.option);
      expect(others).not.toContain(touched);
      const result = await together.chooseMatch(0, first.query, first.option, { applyToSimilar: true });
      if (result.kind !== "applied") throw new Error(result.kind);
      expect([...result.changed.slice(1), ...result.unmatched].sort((a, b) => a - b)).toEqual(others);

      for (const i of result.changed) {
        const { query, option } = await pick(single, i, (t) => t.id === recordingOf[i]);
        await single.chooseMatch(i, query, option);
      }
      expect(together.operations).toEqual(single.operations);
      changed += result.changed.length - 1;
    }
    expect(changed).toBeGreaterThan(rounds);
  }, 30_000);
});
