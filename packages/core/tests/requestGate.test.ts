/** The concurrency limit counts the requests of the TMDB and TVDB clients, not the files waiting for them. */

import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Episode } from "../src/models";
import type { FetchOptions, RenameServiceOptions } from "../src/renameService";
import { RenameService } from "../src/renameService";
import { TMDBClient } from "../src/providers/tmdb";
import { TVDBClient } from "../src/providers/tvdb";
import type { FetchFn } from "../src/providers/base";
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
  if (/^\/3\/tv\/\d+$/.test(p)) {
    const appended = (q.get("append_to_response") ?? "").split(",").filter(Boolean);
    const seasons = [1, 2].map((n) => ({ season_number: n, episode_count: 4 }));
    const parts = appended.map((key) => [key, { season_number: lastNumber(key), episodes: episodes(lastNumber(key)) }]);
    return { json: { id: lastNumber(p), name: `Show ${lastNumber(p)}`, seasons, ...Object.fromEntries(parts) } };
  }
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

/** Without the rate for extra requests (tests/concurrency.test.ts covers it), so nothing depends on time. */
const unpaced = { extraRequestsPerSecond: Infinity };
const CLIENTS = {
  TMDB: (fetch: FetchFn) => Object.assign(new TMDBClient({ apiKey: "k", fetch }), unpaced),
  TVDB: (fetch: FetchFn) => Object.assign(new TVDBClient({ apiKey: "k", fetch }), unpaced),
};

const showFiles = (shows: number[]) =>
  shows.flatMap((n) => [1, 2].flatMap((s) => [1, 2, 3, 4].map((e) => path.join("/m", `Show ${n} S0${s}E0${e}.mkv`))));

async function start(files: string[], options: RenameServiceOptions, fetchOptions: FetchOptions = {}) {
  const service = new RenameService({ musicParser: new FakeMusicParser(), ...options });
  const parsed = await service.parseFiles(files);
  return { service, parsed, done: service.fetchMetadata(parsed, fetchOptions) };
}

describe.each(["TMDB", "TVDB"] as const)("request limit with %s", (name) => {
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
    // Per show: a search, the show, and 2 seasons (one TMDB request; one TVDB request each). And
    // once: a season to compare with its batch (TMDB), or a login (TVDB).
    expect(server.requests).toHaveLength(name === "TVDB" ? 5 * 4 + 1 : 5 * 3 + 1);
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
});

describe("request limit across providers", () => {
  it("canceling while the first season batch is being checked sends nothing more", async () => {
    const server = heldServer();
    const controller = new AbortController();
    const { parsed, done } = await start(
      showFiles([1, 2, 3]),
      { tvProvider: CLIENTS.TMDB(server.fetch), fetchConcurrency: 6 },
      { signal: controller.signal },
    );
    const canceled = expect(done).rejects.toThrow("stop");
    while (!server.paths().some((p) => p.includes("append_to_response"))) {
      server.open.shift()?.();
      await tick();
    }
    const sent = server.requests.length;
    controller.abort(new Error("stop"));
    await canceled;
    for (let i = 0; i < 10; i++) {
      for (const release of server.open.splice(0)) release();
      await tick();
    }
    expect(server.requests).toHaveLength(sent);
    expect(parsed.every((f) => f.matchedMetadata === undefined && f.lookupError === undefined)).toBe(true);
  });

  it("is shared by the movie and TV clients of one run", async () => {
    const server = heldServer();
    const { done } = await start(
      [...showFiles([1, 2, 3]), ...["A", "B", "C", "D"].map((t) => path.join("/m", `Film ${t} (2001).mkv`))],
      { movieProvider: CLIENTS.TMDB(server.fetch), tvProvider: CLIENTS.TVDB(server.fetch), fetchConcurrency: 2 },
    );
    await server.answerAll(done);
    await done;
    expect(server.maxOpen()).toBe(2);
  });

  it("sends a show's later requests ahead of shows asked for after it", async () => {
    const server = heldServer();
    const { done } = await start(showFiles([1, 2, 3]), {
      tvProvider: CLIENTS.TMDB(server.fetch),
      fetchConcurrency: 1,
    });
    await server.answerAll(done);
    // The searches come first (as before). While show 1 is read, its slot
    // goes to show 2; show 3 waits for the seasons of both.
    const sent = server.requests.slice(3).map((r) => [r.url.pathname, r.url.searchParams.get("append_to_response")]);
    expect(sent).toEqual([
      ["/3/tv/1", null],
      ["/3/tv/2", null],
      ["/3/tv/1", "season/1,season/2"],
      ["/3/tv/1/season/1", null], // compared with the first batch
      ["/3/tv/3", null], // show 2's batch waits for the comparison
      ["/3/tv/2", "season/1,season/2"],
      ["/3/tv/3", "season/1,season/2"],
    ]);
  });

  it("does not make a search from a prompt wait behind the run's requests", async () => {
    const server = heldServer();
    const tmdb = CLIENTS.TMDB(server.fetch);
    const several = Object.assign(CLIENTS.TMDB(server.fetch), {
      searchShow: async (title: string) => {
        const found = await tmdb.searchShow(title);
        return [...found, ...found.map((show) => ({ ...show, id: show.id + 100 }))];
      },
    });
    let searched = false;
    const { done } = await start(showFiles([1, 2, 3]), {
      tvProvider: several,
      fetchConcurrency: 1,
      selectionCallback: async () => {
        if (!searched) {
          searched = true;
          const search = tmdb.searchShow("Other words 9");
          await tick();
          // Sent although the only slot is taken.
          expect(server.paths().some((p) => p.includes("Other+words"))).toBe(true);
          for (const release of server.open.splice(0)) release();
          await search;
        }
        return 0;
      },
    });
    await server.answerAll(done);
    await done;
    expect(searched).toBe(true);
  });

  it.each<[string, MockReply, number]>([
    ["a 429", { status: 429, headers: { "Retry-After": "0" } }, 0],
    ["a server error", { status: 503 }, 0],
    ["a dropped connection", new TypeError("fetch failed"), 0],
  ])("goes back to one lookup per slot after %s", async (_name, trouble, lost) => {
    let troubled = false;
    let open = 0;
    let maxOpen = 0;
    const { fetch } = mockFetch([
      {
        path: /.*/,
        reply: async (request) => {
          // Only requests sent after the trouble count; earlier ones finish first.
          const after = troubled;
          if (after) maxOpen = Math.max(maxOpen, ++open);
          await tick();
          await tick();
          if (after) open -= 1;
          if (!troubled && request.url.pathname.includes("/season/")) {
            troubled = true;
            return trouble;
          }
          return reply(request);
        },
      },
    ]);
    const { parsed, done } = await start(
      Array.from({ length: 9 }, (_, i) => showFiles([i + 1])).flat(),
      { tvProvider: CLIENTS.TMDB(fetch), fetchConcurrency: 4 },
    );
    await done;
    // The 4 oldest files want one or two different requests at a time (and a 429 is tried again).
    expect(maxOpen).toBeLessThanOrEqual(3);
    // The season requested alone to check the first batch fails, and is requested again.
    expect(parsed.filter((f) => !f.matchedMetadata).length).toBe(lost);
  });
});
