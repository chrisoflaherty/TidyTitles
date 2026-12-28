/** Files that want the same TV search or season wait for the first of them without holding a slot. */

import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Episode } from "../src/models";
import type { FetchOptions, RenameServiceOptions } from "../src/renameService";
import { RenameService } from "../src/renameService";
import { TMDBClient } from "../src/providers/tmdb";
import { TVDBClient } from "../src/providers/tvdb";
import type { FetchFn } from "../src/providers/base";
import type { ResponseCache } from "../src/providers/util";
import { FakeMusicParser } from "./fakes";
import { mockFetch, type MockReply, type RecordedRequest } from "./providers/mock-fetch";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const lastNumber = (text: string) => Number(/(\d+)\D*$/.exec(text)![1]);
const episodes = (season: number) =>
  Array.from({ length: 4 }, (_, i) => ({ season_number: season, episode_number: i + 1, name: `T${season}x${i + 1}` }));

/** Shows named "Show N" (id N) with 2 seasons of 4 episodes, and movies, on TMDB and TVDB. */
function reply(request: RecordedRequest): MockReply {
  const { pathname: p, searchParams: q } = request.url;
  if (p === "/3/search/movie") return { json: { results: [{ id: 1, title: q.get("query") }] } };
  if (p === "/3/search/tv") return { json: { results: [{ id: lastNumber(q.get("query")!), name: q.get("query") }] } };
  if (/^\/3\/tv\/\d+$/.test(p)) return { json: { id: lastNumber(p), name: `Show ${lastNumber(p)}` } };
  if (/\/season\/\d+$/.test(p)) return { json: { episodes: episodes(lastNumber(p)) } };
  if (p === "/v4/login") return { json: { data: { token: "t" } } };
  if (p === "/v4/search") return { json: { data: [{ tvdb_id: String(lastNumber(q.get("query")!)), name: q.get("query") }] } };
  if (/^\/v4\/series\/\d+$/.test(p)) return { json: { data: { id: lastNumber(p), name: `Show ${lastNumber(p)}`, originalLanguage: "eng" } } };
  const season = Number(q.get("season"));
  return {
    json: {
      data: { episodes: episodes(season).map((e) => ({ seasonNumber: season, number: e.episode_number, name: e.name })) },
    },
  };
}

/** A server whose requests stay open until the test answers them. */
function heldServer() {
  const open: Array<() => void> = [];
  let maxOpen = 0;
  const { fetch, requests } = mockFetch([
    {
      path: /.*/,
      method: "GET",
      reply: async (request) => {
        await new Promise<void>((resolve) => {
          open.push(resolve);
          maxOpen = Math.max(maxOpen, open.length);
        });
        return reply(request);
      },
    },
    { path: /.*/, method: "POST", reply },
  ]);
  return {
    fetch,
    requests,
    open,
    maxOpen: () => maxOpen,
    paths: () => requests.map((r) => `${r.url.pathname}${r.url.search}`),
    async answerAll(done: Promise<unknown>) {
      let finished = false;
      const end = () => (finished = true);
      done.then(end, end);
      while (!finished) {
        open.shift()?.();
        await tick();
      }
    },
  };
}

/** Cache answers in memory, as the app does on disk. */
function memoryCache(): ResponseCache {
  const entries = new Map<string, unknown>();
  const key = (...parts: unknown[]) => JSON.stringify(parts);
  return {
    get: (provider, endpoint, params) => entries.get(key(provider, endpoint, params)),
    set: (provider, endpoint, params, response) => void entries.set(key(provider, endpoint, params), response),
  };
}

const CLIENTS = {
  TMDB: (fetch: FetchFn) => new TMDBClient({ apiKey: "k", fetch, cache: memoryCache() }),
  TVDB: (fetch: FetchFn) => new TVDBClient({ apiKey: "k", fetch, cache: memoryCache() }),
};

const showFiles = (shows: number[]) =>
  shows.flatMap((n) => [1, 2].flatMap((s) => [1, 2, 3, 4].map((e) => path.join("/m", `Show ${n} S0${s}E0${e}.mkv`))));

async function start(files: string[], options: RenameServiceOptions, fetchOptions: FetchOptions = {}) {
  const service = new RenameService({ musicParser: new FakeMusicParser(), ...options });
  const parsed = await service.parseFiles(files);
  return { service, parsed, done: service.fetchMetadata(parsed, fetchOptions) };
}

describe.each(["TMDB", "TVDB"] as const)("TV lookups with %s", (name) => {
  it("fills every slot with a request of its own, and sends each request once", async () => {
    const server = heldServer();
    const progress: number[] = [];
    const { parsed, done } = await start(
      showFiles([1, 2, 3, 4, 5]),
      { tvProvider: CLIENTS[name](server.fetch), fetchConcurrency: 3 },
      { progressCallback: (current) => progress.push(current) },
    );
    await tick();
    await tick();
    // The 8 files of the first show wait for one search; the other slots are free for other shows.
    expect(server.open).toHaveLength(3);
    await server.answerAll(done);

    expect(server.maxOpen()).toBe(3);
    // Per show: a search, the show, and 2 seasons (and one TVDB login).
    expect(server.requests).toHaveLength(5 * 4 + (name === "TVDB" ? 1 : 0));
    expect(new Set(server.paths()).size).toBe(server.requests.length);
    expect(progress).toEqual(parsed.map((_, i) => i + 1));
    expect(
      parsed.map((f) => {
        const e = f.matchedMetadata as Episode;
        return `${e.show.id} ${e.title}`;
      }),
    ).toEqual([1, 2, 3, 4, 5].flatMap((n) => [1, 2].flatMap((s) => [1, 2, 3, 4].map((e) => `${n} T${s}x${e}`))));
  });

  it("canceling stops the requests still waiting, and the client works afterward", async () => {
    const server = heldServer();
    const controller = new AbortController();
    const { service, parsed, done } = await start(
      showFiles([1, 2, 3, 4, 5]),
      { tvProvider: CLIENTS[name](server.fetch), fetchConcurrency: 2 },
      { signal: controller.signal },
    );
    await tick();
    await tick();
    const sent = server.requests.length;
    controller.abort(new Error("stop"));
    await expect(done).rejects.toThrow("stop");
    for (const release of server.open.splice(0)) release();
    await tick();
    await tick();
    expect(server.requests).toHaveLength(sent);
    expect(parsed.every((f) => f.matchedMetadata === undefined && f.lookupError === undefined)).toBe(true);

    const again = service.fetchMetadata(parsed);
    await server.answerAll(again);
    await again;
    expect(parsed.every((f) => f.matchedMetadata !== undefined)).toBe(true);
  });

  it("loses only the first file when the first try of a request fails", async () => {
    const failed = new Set<string>();
    const { fetch } = mockFetch([
      { path: /login/, method: "POST", reply },
      {
        path: /.*/,
        reply: async (request) => {
          await tick();
          const { pathname, searchParams } = request.url;
          // "search", or the season asked for (TMDB in the path, TVDB in the query).
          const wanted = /search|season\/\d+/.exec(pathname)?.[0] ?? searchParams.get("season");
          if (wanted && !failed.has(wanted)) {
            failed.add(wanted);
            return new TypeError("fetch failed");
          }
          return reply(request);
        },
      },
    ]);
    const { parsed, done } = await start(showFiles([1]), { tvProvider: CLIENTS[name](fetch) });
    await done;
    // File 1 loses its search, and the first file after it in each season loses the season.
    expect(parsed.map((f) => f.matchedMetadata !== undefined)).toEqual([false, false, true, true, false, true, true, true]);
  });

  it("asks again, as many files at a time as there are slots, when a request keeps failing", async () => {
    const { fetch, requests } = mockFetch([
      { path: /login/, method: "POST", reply },
      { path: /.*/, reply: async () => (await tick(), new TypeError("fetch failed")) },
    ]);
    const { parsed, done } = await start(showFiles([1, 2]), { tvProvider: CLIENTS[name](fetch), fetchConcurrency: 4 });
    await done;
    expect(parsed.every((f) => f.lookupError?.kind === "provider")).toBe(true);
    // 2 first files, then groups of up to 4 of the other 14 sharing one search.
    expect(requests.filter((r) => r.url.pathname.includes("search")).length).toBeLessThanOrEqual(2 + 6);
  });
});
