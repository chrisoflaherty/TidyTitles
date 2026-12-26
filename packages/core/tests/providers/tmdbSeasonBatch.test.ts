/** TMDB seasons wanted at the same time come in one show request (`append_to_response`). */

import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/providers/base";
import { TMDBClient, TMDB_MAX_APPENDED } from "../../src/providers/tmdb";
import type { QueryParams, ResponseCache } from "../../src/providers/util";
import { mockFetch, type MockReply } from "./mock-fetch";

const season = (n: number) => ({
  season_number: n,
  episodes: [{ season_number: n, episode_number: 1, name: `Title ${n}x1` }],
});

/** A show whose seasons can be requested alone or appended; `appended` edits the batched ones. */
function server(appended: (n: number) => unknown = season, batchReply?: MockReply) {
  return mockFetch([
    {
      path: "/3/tv/7",
      reply: ({ url }) => {
        const keys = (url.searchParams.get("append_to_response") ?? "").split(",").filter(Boolean);
        if (keys.length > 0 && batchReply) return batchReply;
        const parts = keys.map((key) => [key, appended(Number(key.slice("season/".length)))]);
        return { json: { id: 7, name: "Show", ...Object.fromEntries(parts) } };
      },
    },
    {
      path: /^\/3\/tv\/7\/season\/\d+$/,
      reply: ({ url }) => {
        const n = Number(url.pathname.split("/").pop());
        return n < 90 ? { json: season(n) } : { status: 404 };
      },
    },
  ]);
}

class MapCache implements ResponseCache {
  readonly entries = new Map<string, unknown>();
  private key = (provider: string, endpoint: string, params: QueryParams) => JSON.stringify([provider, endpoint, params]);
  get(provider: string, endpoint: string, params: QueryParams): unknown {
    return this.entries.get(this.key(provider, endpoint, params));
  }
  set(provider: string, endpoint: string, params: QueryParams, response: unknown): void {
    this.entries.set(this.key(provider, endpoint, params), response);
  }
}

const client = (fetch: FetchFn, cache?: ResponseCache) => new TMDBClient({ apiKey: "k", fetch, cache });
const titles = async (tmdb: TMDBClient, seasons: number[]) =>
  (await Promise.all(seasons.map((n) => tmdb.getEpisode(7, n, 1)))).map((e) => e?.title);
const sent = (requests: Array<{ url: URL }>) =>
  requests.map((r) => r.url.searchParams.get("append_to_response") ?? r.url.pathname.replace("/3/tv/7", "show"));

describe("TMDB season batches", () => {
  it("fetches exactly the seasons asked for in one request", async () => {
    const { fetch, requests } = server();
    expect(await titles(client(fetch), [1, 1, 3, 5])).toEqual(["Title 1x1", "Title 1x1", "Title 3x1", "Title 5x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/3,season/5"]);
  });

  it("requests a single season as before", async () => {
    const { fetch, requests } = server();
    expect(await titles(client(fetch), [2, 2])).toEqual(["Title 2x1", "Title 2x1"]);
    expect(sent(requests)).toEqual(["show", "show/season/2"]);
  });

  it("appends at most 20 seasons per request", async () => {
    const { fetch, requests } = server();
    const seasons = Array.from({ length: 45 }, (_, i) => i + 1);
    expect(await titles(client(fetch), seasons)).toEqual(seasons.map((n) => `Title ${n}x1`));
    expect(sent(requests).slice(1).map((s) => s.split(",").length)).toEqual([TMDB_MAX_APPENDED, TMDB_MAX_APPENDED, 5]);
  });

  it.each([
    ["missing", undefined],
    ["an error object", { success: false, status_code: 34 }],
    ["another season", season(9)],
    ["without episodes", { season_number: 2 }],
    ["with malformed episodes", { season_number: 2, episodes: [null] }],
  ])("requests a season by itself when the appended one is %s", async (_name, bad) => {
    const { fetch, requests } = server((n) => (n === 2 ? bad : season(n)));
    expect(await titles(client(fetch), [1, 2, 3])).toEqual(["Title 1x1", "Title 2x1", "Title 3x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/2,season/3", "show/season/2"]);
  });

  it.each<[string, MockReply]>([
    ["an HTTP error", { status: 500 }],
    ["a dropped connection", new TypeError("fetch failed")],
    ["invalid JSON", { body: "<html>" }],
  ])("requests every season by itself after %s", async (_name, batchReply) => {
    const { fetch, requests } = server(season, batchReply);
    expect(await titles(client(fetch), [1, 2])).toEqual(["Title 1x1", "Title 2x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/2", "show/season/1", "show/season/2"]);
  });

  it("stops appending once a response carries none of the seasons", async () => {
    const { fetch, requests } = server(() => undefined);
    const tmdb = client(fetch);
    await titles(tmdb, [1, 2]);
    expect(await titles(tmdb, [3, 4])).toEqual(["Title 3x1", "Title 4x1"]);
    expect(sent(requests).slice(-2)).toEqual(["show/season/3", "show/season/4"]);
  });

  it("asks again for a failed season by itself, not in another batch", async () => {
    const { fetch, requests } = server((n) => (n < 90 ? season(n) : undefined));
    const tmdb = client(fetch);
    await titles(tmdb, [1, 98, 99]);
    await titles(tmdb, [98, 99]);
    const failed = ["show/season/98", "show/season/99"];
    expect(sent(requests)).toEqual(["show", "season/1,season/98,season/99", ...failed, ...failed]);
  });

  it("finds no episode in a season that does not exist, as before", async () => {
    const { fetch } = server((n) => (n < 90 ? season(n) : undefined));
    expect(await titles(client(fetch), [1, 99])).toEqual(["Title 1x1", undefined]);
  });

  it("reads and writes the cache entries of single season requests", async () => {
    const alone = new MapCache();
    const first = server();
    for (const n of [1, 2]) await titles(client(first.fetch, alone), [n]);

    const batched = new MapCache();
    await titles(client(server().fetch, batched), [1, 2]);
    expect([...batched.entries].sort()).toEqual([...alone.entries].sort());

    // Seasons already cached are not fetched again.
    const { fetch, requests } = server();
    expect(await titles(client(fetch, alone), [1, 2, 3])).toEqual(["Title 1x1", "Title 2x1", "Title 3x1"]);
    expect(sent(requests)).toEqual(["show/season/3"]);
  });
});
