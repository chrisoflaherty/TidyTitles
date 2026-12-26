/** TMDB seasons wanted at the same time come in one show request (`append_to_response`). */

import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/providers/base";
import { TMDBClient, TMDB_MAX_APPENDED } from "../../src/providers/tmdb";
import type { QueryParams, ResponseCache } from "../../src/providers/util";
import { mockFetch, type MockReply } from "./mock-fetch";

const episode = (n: number, title = `Title ${n}x1`) => ({ season_number: n, episode_number: 1, name: title });
const season = (n: number) => ({ season_number: n, episodes: [episode(n)] });
/** Seasons 1 to 50 exist, and the show also lists season 80, which does not. */
const listed = [...Array.from({ length: 50 }, (_, i) => i + 1), 80].map((n) => ({ season_number: n, episode_count: 1 }));

/** A show whose seasons can be requested alone or appended; `appended` edits the batched ones. */
function server(appended: (n: number, language: string) => unknown = season, batchReply?: MockReply) {
  return mockFetch([
    {
      path: "/3/tv/7",
      reply: ({ url }) => {
        const keys = (url.searchParams.get("append_to_response") ?? "").split(",").filter(Boolean);
        if (keys.length > 0 && batchReply) return batchReply;
        const parts = keys.map((key) => [key, appended(Number(key.slice("season/".length)), url.searchParams.get("language")!)]);
        return { json: { id: 7, name: "Show", seasons: listed, ...Object.fromEntries(parts) } };
      },
    },
    {
      path: /^\/3\/tv\/7\/season\/\d+$/,
      reply: ({ url }) => {
        const n = Number(url.pathname.split("/").pop());
        return n <= 50 ? { json: season(n) } : { status: 404 };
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
  it("fetches exactly the seasons asked for in one request, and one of them alone to compare", async () => {
    const { fetch, requests } = server();
    expect(await titles(client(fetch), [1, 1, 3, 5])).toEqual(["Title 1x1", "Title 1x1", "Title 3x1", "Title 5x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/3,season/5", "show/season/1"]);
  });

  it("compares once per run", async () => {
    const { fetch, requests } = server();
    const tmdb = client(fetch);
    await titles(tmdb, [1, 2]);
    expect(await titles(tmdb, [3, 4])).toEqual(["Title 3x1", "Title 4x1"]);
    expect(sent(requests).slice(3)).toEqual(["season/3,season/4"]);
  });

  it("requests a single season as before", async () => {
    const { fetch, requests } = server();
    expect(await titles(client(fetch), [2, 2])).toEqual(["Title 2x1", "Title 2x1"]);
    expect(sent(requests)).toEqual(["show", "show/season/2"]);
  });

  it("splits many seasons over several requests, which wait for the comparison", async () => {
    const { fetch, requests } = server();
    const seasons = Array.from({ length: 25 }, (_, i) => i + 1);
    expect(await titles(client(fetch), seasons)).toEqual(seasons.map((n) => `Title ${n}x1`));
    expect(sent(requests).slice(1).map((s) => s.split(",").length)).toEqual([TMDB_MAX_APPENDED, 1, TMDB_MAX_APPENDED, 5]);
    expect(sent(requests)[2]).toBe("show/season/1");
  });

  const alone = (...seasons: number[]) => seasons.map((n) => `show/season/${n}`);

  it.each<[string, unknown]>([
    ["missing", undefined],
    ["an error object", { success: false, status_code: 34 }],
    ["another season", season(9)],
    ["without episodes", { season_number: 2 }],
    ["short of episodes", { season_number: 2, episodes: [] }],
    ["with malformed episodes", { season_number: 2, episodes: [null] }],
    ["with an unnumbered episode", { season_number: 2, episodes: [{ season_number: 2, name: "x" }] }],
    ["with another season's episodes", { season_number: 2, episodes: [episode(3)] }],
  ])("uses no part of a batch and sends no more when one season is %s", async (_name, bad) => {
    // In the first batch, and in a later one.
    for (const badSeason of [2, 12]) {
      const edited = (n: number) =>
        n === badSeason ? (bad && JSON.parse(JSON.stringify(bad).replace(/:2/g, `:${n}`))) : season(n);
      const { fetch, requests } = server(edited);
      const tmdb = client(fetch);
      const first = badSeason === 2 ? [1, 2, 3] : [1, 3];
      expect(await titles(tmdb, first)).toEqual(first.map((n) => `Title ${n}x1`));
      if (badSeason === 12) {
        expect(await titles(tmdb, [11, 12])).toEqual(["Title 11x1", "Title 12x1"]);
        expect(sent(requests).slice(3)).toEqual(["season/11,season/12", ...alone(11, 12)]);
      }
      const before = requests.length;
      expect(await titles(tmdb, [21, 22])).toEqual(["Title 21x1", "Title 22x1"]);
      expect(sent(requests).slice(before)).toEqual(alone(21, 22));
    }
  });

  it("drops the batch and sends no more when the season requested alone differs", async () => {
    const cache = new MapCache();
    const { fetch, requests } = server((n) => ({ season_number: n, episodes: [episode(n, "Other title")] }));
    const tmdb = client(fetch, cache);
    expect(await titles(tmdb, [1, 2])).toEqual(["Title 1x1", "Title 2x1"]);
    expect(await titles(tmdb, [3, 4])).toEqual(["Title 3x1", "Title 4x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/2", ...alone(1, 2, 3, 4)]);
    expect(JSON.stringify([...cache.entries])).not.toContain("Other title");
  });

  it("compares in each language", async () => {
    // Placeholder names in German send the client to the English season, whose batch is wrong.
    const { fetch, requests } = mockFetch([
      {
        path: /.*/,
        reply: ({ url }) => {
          const german = url.searchParams.get("language") === "de-DE";
          const make = (n: number, appended: boolean) => ({
            season_number: n,
            episodes: [episode(n, german ? "Folge 1" : appended ? "Wrong" : `Title ${n}x1`)],
          });
          const single = /season\/(\d+)$/.exec(url.pathname);
          if (single) return { json: make(Number(single[1]), false) };
          const keys = (url.searchParams.get("append_to_response") ?? "").split(",").filter(Boolean);
          const parts = keys.map((key) => [key, make(Number(key.slice("season/".length)), true)]);
          return { json: { id: 7, name: "Show", seasons: listed, ...Object.fromEntries(parts) } };
        },
      },
    ]);
    const tmdb = new TMDBClient({ apiKey: "k", fetch, language: "de-DE" });
    expect(await titles(tmdb, [1, 2])).toEqual(["Title 1x1", "Title 2x1"]);
    expect(sent(requests).filter((r) => r.includes(","))).toHaveLength(2);
  });

  it.each<[string, MockReply]>([
    ["an HTTP error", { status: 500 }],
    ["a dropped connection", new TypeError("fetch failed")],
    ["invalid JSON", { body: "<html>" }],
    ["another show", { json: { id: 8, name: "Other", "season/1": season(1), "season/2": season(2) } }],
  ])("requests every season by itself after %s", async (_name, batchReply) => {
    const { fetch, requests } = server(season, batchReply);
    const tmdb = client(fetch);
    expect(await titles(tmdb, [1, 2])).toEqual(["Title 1x1", "Title 2x1"]);
    expect(await titles(tmdb, [3, 4])).toEqual(["Title 3x1", "Title 4x1"]);
    expect(sent(requests)).toEqual(["show", "season/1,season/2", ...alone(1, 2, 3, 4)]);
  });

  it("never appends a season the show does not list, and finds no episode in it, as before", async () => {
    const { fetch, requests } = server();
    expect(await titles(client(fetch), [1, 2, 99])).toEqual(["Title 1x1", "Title 2x1", undefined]);
    expect(sent(requests).sort()).toEqual(["season/1,season/2", "show", ...alone(1, 99)].sort());
  });

  it("finds the other seasons when a listed one does not exist", async () => {
    const { fetch } = server((n) => (n <= 50 ? season(n) : undefined));
    expect(await titles(client(fetch), [1, 80])).toEqual(["Title 1x1", undefined]);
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
