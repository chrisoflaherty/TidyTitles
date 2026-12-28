/**
 * TVDB episode orders, pagination, air dates, absolute numbers, and
 * translations, against a scripted TVDB (no network).
 */

import { describe, expect, it } from "vitest";
import { EpisodeOrderUnavailableError, RateLimitError } from "../../src/errors";
import { TVDBClient, type TVDBClientOptions } from "../../src/providers/tvdb";
import { mockFetch, queryOf, type RecordedRequest, type Route } from "./mock-fetch";
import { testCache } from "./test-cache";

const LOGIN: Route = { method: "POST", path: "/v4/login", reply: { json: { data: { token: "t" } } } };

interface Ep {
  id: number;
  seasonNumber: number;
  number: number;
  name?: string | null;
  aired?: string;
  absoluteNumber?: number;
  nameTranslations?: string[];
}

/** A scripted show: listings per season type, paged; translations by language. */
function tvdb(options: {
  series?: Record<string, unknown>;
  listings: Record<string, Ep[]>;
  pageSize?: number;
  /** Episode names in other languages: language -> id -> name. */
  episodeNames?: Record<string, Record<number, string | null>>;
  /** Series names in other languages. */
  seriesNames?: Record<string, string>;
  /** When false, translated listings carry no `episodes` (as the swagger documents). */
  translatedListings?: boolean;
}) {
  const pageSize = options.pageSize ?? 500;
  const series = { id: 100, name: "Show", year: "2010", originalLanguage: "eng", nameTranslations: ["eng"], ...options.series };
  const page = (all: Ep[], request: RecordedRequest, lang?: string) => {
    const q = queryOf(request);
    let rows = all;
    if (q.season !== undefined) rows = rows.filter((e) => e.seasonNumber === Number(q.season));
    if (q.airDate !== undefined) rows = rows.filter((e) => e.aired === q.airDate);
    const n = Number(q.page ?? 0);
    const slice = rows.slice(n * pageSize, (n + 1) * pageSize).map((e) =>
      lang ? { ...e, name: options.episodeNames?.[lang]?.[e.id] ?? null } : e,
    );
    const more = (n + 1) * pageSize < rows.length;
    return {
      json: {
        status: "success",
        data: lang && options.translatedListings === false ? { series } : { series, episodes: slice },
        links: { prev: null, self: "x", next: more ? `x?page=${n + 1}` : null, total_items: rows.length, page_size: pageSize },
      },
    };
  };
  const routes: Route[] = [
    LOGIN,
    { path: "/v4/series/100", reply: { json: { data: series } } },
    {
      path: /^\/v4\/series\/100\/translations\/\w+$/,
      reply: (r) => {
        const lang = r.url.pathname.split("/").pop()!;
        const name = options.seriesNames?.[lang];
        return name ? { json: { data: { name, language: lang } } } : { status: 404, json: {} };
      },
    },
    {
      path: /^\/v4\/episodes\/\d+\/translations\/\w+$/,
      reply: (r) => {
        const parts = r.url.pathname.split("/");
        const name = options.episodeNames?.[parts[5]!]?.[Number(parts[3])];
        return name ? { json: { data: { name } } } : { status: 404, json: {} };
      },
    },
    {
      path: /^\/v4\/series\/100\/episodes\/\w+(\/\w+)?$/,
      reply: (r) => {
        const [, , , , , type, lang] = r.url.pathname.split("/");
        return page(options.listings[type!] ?? [], r, lang);
      },
    },
  ];
  return mockFetch(routes);
}

const client = (fetch: TVDBClientOptions["fetch"], options: Partial<TVDBClientOptions> = {}) =>
  new TVDBClient({ apiKey: "k", fetch, ...options });

const paths = (requests: RecordedRequest[]) =>
  requests.filter((r) => r.method === "GET").map((r) => `${r.url.pathname}${r.url.search}`);

const season = (s: number, count: number, startId = s * 1000, startAbs = 0): Ep[] =>
  Array.from({ length: count }, (_, i) => ({
    id: startId + i + 1,
    seasonNumber: s,
    number: i + 1,
    name: `S${s}E${i + 1}`,
    aired: `2010-0${s}-${String(i + 1).padStart(2, "0")}`,
    ...(startAbs ? { absoluteNumber: startAbs + i } : {}),
  }));

describe("TVDB episode orders", () => {
  const official = [...season(0, 2), ...season(1, 3, 1000, 1), ...season(2, 3, 2000, 4)];
  const dvd = [
    { id: 1001, seasonNumber: 1, number: 2, name: "S1E1" },
    { id: 1002, seasonNumber: 1, number: 1, name: "S1E2" },
  ];

  it("reads aired numbers from the official listing", async () => {
    const { fetch, requests } = tvdb({ listings: { official } });
    const episode = await client(fetch).getEpisode(100, 2, 3);
    expect(episode).toMatchObject({ season: 2, episode: 3, title: "S2E3", airDate: "2010-02-03" });
    expect(paths(requests)).toContain("/v4/series/100/episodes/official?page=0&season=2");
  });

  it("finds specials in season 0", async () => {
    const { fetch } = tvdb({ listings: { official } });
    expect(await client(fetch).getEpisode(100, 0, 2)).toMatchObject({ season: 0, episode: 2, title: "S0E2" });
    const absolute = tvdb({ listings: { official } });
    // Specials keep aired numbers in absolute order.
    expect(await client(absolute.fetch, { episodeOrder: "absolute" }).getEpisode(100, 0, 1)).toMatchObject({
      season: 0,
      episode: 1,
    });
  });

  it("reads DVD numbers from the dvd listing", async () => {
    const { fetch, requests } = tvdb({ listings: { official, dvd } });
    const episode = await client(fetch, { episodeOrder: "dvd" }).getEpisode(100, 1, 1);
    expect(episode).toMatchObject({ season: 1, episode: 1, title: "S1E2" });
    expect(paths(requests)).toContain("/v4/series/100/episodes/dvd?page=0&season=1");
  });

  it("reports a show with no DVD order as order_unavailable, not as no match", async () => {
    const { fetch } = tvdb({ listings: { official } });
    const error = await client(fetch, { episodeOrder: "dvd" }).getEpisode(100, 1, 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EpisodeOrderUnavailableError);
    expect(error).toMatchObject({ provider: "tvdb", order: "dvd" });
  });

  it("checks an empty unfiltered listing only once without a disk cache", async () => {
    const { fetch, requests } = tvdb({ listings: { dvd: [] } });
    const c = client(fetch, { episodeOrder: "dvd" });
    await expect(c.getEpisodeByAbsoluteNumber(100, 1)).rejects.toBeInstanceOf(EpisodeOrderUnavailableError);
    await expect(c.getEpisode(100, 1, 1)).rejects.toBeInstanceOf(EpisodeOrderUnavailableError);
    expect(paths(requests).filter((p) => p.endsWith("/dvd?page=0"))).toHaveLength(1);
  });

  it("propagates cache errors during an order check", async () => {
    const { fetch } = tvdb({ listings: { dvd: [] } });
    const c = client(fetch, {
      episodeOrder: "dvd",
      cache: {
        get(_provider, endpoint, params) {
          if (endpoint.endsWith("/dvd") && params.season === undefined) throw new Error("cache failed");
        },
        set() {},
      },
    });
    await expect(c.getEpisode(100, 1, 1)).rejects.toThrow("cache failed");
  });

  it("retries failed series and listing requests on the same client", async () => {
    let shows = 0;
    let listings = 0;
    const series = { id: 100, name: "Show", originalLanguage: "eng" };
    const { fetch } = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: () => ++shows === 1 ? { status: 503 } : { json: { data: series } } },
      {
        path: "/v4/series/100/episodes/official",
        reply: () => ++listings === 1 ? { status: 503 } : { json: { data: { episodes: official } } },
      },
    ]);
    const c = client(fetch);
    expect(await c.getShow(100)).toBeUndefined();
    expect(await c.getEpisode(100, 1, 1)).toBeUndefined();
    expect((await c.getEpisode(100, 1, 1))?.title).toBe("S1E1");
    expect([shows, listings]).toEqual([2, 2]);
  });

  it("in absolute order, the episode number is the absolute number, named in season 1", async () => {
    const absolute = [{ id: 2002, seasonNumber: 1, number: 5, name: "Abs five" }];
    const { fetch } = tvdb({ listings: { official, absolute } });
    expect(await client(fetch, { episodeOrder: "absolute" }).getEpisode(100, 1, 5)).toMatchObject({
      season: 1,
      episode: 5,
      absoluteNumber: 5,
      title: "Abs five",
    });
  });

  it("reads every page of a long season, and each page once per run", async () => {
    const long = season(1, 1200);
    const { fetch, requests } = tvdb({ listings: { official: long } });
    const c = client(fetch);
    const [a, b] = await Promise.all([c.getEpisode(100, 1, 1100), c.getEpisode(100, 1, 3)]);
    expect(a?.title).toBe("S1E1100");
    expect(b?.title).toBe("S1E3");
    await c.getEpisode(100, 1, 7);
    const pages = paths(requests).filter((p) => p.includes("/episodes/official"));
    expect(pages).toEqual([
      "/v4/series/100/episodes/official?page=0&season=1",
      "/v4/series/100/episodes/official?page=1&season=1",
      "/v4/series/100/episodes/official?page=2&season=1",
    ]);
    expect(paths(requests).filter((p) => p === "/v4/series/100")).toHaveLength(1);
  });

  it("stops at the page limit", async () => {
    const { fetch, requests } = tvdb({ listings: { official: season(1, 300) }, pageSize: 1 });
    await client(fetch).getEpisode(100, 1, 300);
    expect(paths(requests).filter((p) => p.includes("/episodes/official"))).toHaveLength(100);
  });

  it("still reports rate limiting from a listing", async () => {
    const { fetch } = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: { json: { data: { id: 100, name: "Show", originalLanguage: "eng" } } } },
      { path: "/v4/series/100/episodes/official", reply: { status: 400, json: {} } },
    ]);
    expect(await client(fetch).getEpisode(100, 1, 1)).toBeUndefined();
    const limited = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: { json: { data: { id: 100, name: "Show", originalLanguage: "eng" } } } },
      { path: "/v4/series/100/episodes/official", reply: { status: 429, json: {} } },
    ]);
    await expect(
      client(limited.fetch, { rateLimitRetry: { retries: 0 } }).getEpisode(100, 1, 1),
    ).rejects.toBeInstanceOf(RateLimitError);
  });
});

describe("TVDB air dates and absolute numbers", () => {
  it("finds an episode by air date with the airDate filter", async () => {
    const official = [
      { id: 1, seasonNumber: 0, number: 1, name: "Special", aired: "2024-03-15" },
      { id: 2, seasonNumber: 29, number: 70, name: "Guest", aired: "2024-03-15" },
      { id: 3, seasonNumber: 29, number: 71, name: "Other", aired: "2024-03-18" },
    ];
    const { fetch, requests } = tvdb({ listings: { official } });
    const episode = await client(fetch).getEpisodeByAirDate(100, "2024-03-15");
    expect(episode).toMatchObject({ season: 29, episode: 70, title: "Guest", airDate: "2024-03-15" });
    expect(paths(requests)).toContain("/v4/series/100/episodes/official?page=0&airDate=2024-03-15");
    expect(await client(fetch).getEpisodeByAirDate(100, "2024-03-16")).toBeUndefined();
  });

  it("reads the whole listing once after two dates of the same show", async () => {
    const official = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      seasonNumber: 1,
      number: i + 1,
      name: `Day ${i + 1}`,
      aired: `2024-03-1${i}`,
    }));
    const { fetch, requests } = tvdb({ listings: { official } });
    const c = client(fetch);
    for (let i = 0; i < 6; i++) {
      expect((await c.getEpisodeByAirDate(100, `2024-03-1${i}`))?.title).toBe(`Day ${i + 1}`);
    }
    expect(paths(requests).filter((p) => p.includes("/episodes/official"))).toEqual([
      "/v4/series/100/episodes/official?page=0&airDate=2024-03-10",
      "/v4/series/100/episodes/official?page=0&airDate=2024-03-11",
      "/v4/series/100/episodes/official?page=0",
    ]);
  });

  it("picks the same episode from the whole listing: regular before special, first of equals, no bad dates", async () => {
    const official = [
      { id: 1, seasonNumber: 0, number: 1, name: "Special first", aired: "2024-03-10" },
      { id: 2, seasonNumber: 1, number: 1, name: "Regular", aired: "2024-03-10" },
      { id: 3, seasonNumber: 1, number: 2, name: "Later regular", aired: "2024-03-10" },
      { id: 4, seasonNumber: 1, number: 3, name: "Regular first", aired: "2024-03-11" },
      { id: 5, seasonNumber: 0, number: 2, name: "Special after", aired: "2024-03-11" },
      { id: 6, seasonNumber: 0, number: 3, name: "Only special", aired: "20240312" },
      { id: 7, seasonNumber: 0, number: 4, name: "Second special", aired: "2024-03-12" },
      { id: 8, seasonNumber: 1, number: 4, name: "No date" },
      { id: 9, seasonNumber: 1, number: 5, name: "Bad date", aired: "2024-02-30" },
    ];
    const { fetch } = tvdb({ listings: { official } });
    const c = client(fetch);
    // The first two dates are asked for one at a time; the rest read the listing.
    await c.getEpisodeByAirDate(100, "2000-01-01");
    await c.getEpisodeByAirDate(100, "2000-01-02");
    const title = async (date: string) => (await c.getEpisodeByAirDate(100, date))?.title;
    expect(await title("2024-03-10")).toBe("Regular");
    expect(await title("2024-03-11")).toBe("Regular first");
    expect(await title("2024-03-12")).toBe("Only special");
    expect(await title("2024-02-30")).toBeUndefined();
    expect(await title("2024-03-13")).toBeUndefined();
  });

  it("reads a listing's air dates once, however many dates are looked up, for each show", async () => {
    const count = 300;
    let reads = 0;
    const date = (i: number) => new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);
    const listing = (show: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: show * 1000 + i,
        seasonNumber: 1,
        number: i + 1,
        name: `Show ${show} day ${i + 1}`,
        get aired() {
          reads++;
          return date(i);
        },
      }));
    const listings = new Map([1, 2].map((show) => [`/series/${show}/episodes/official`, listing(show)]));
    // Cached responses are used as they are, so the getters above see every read.
    const cache = {
      get: (_provider: string, endpoint: string) => {
        const episodes = listings.get(endpoint);
        return { data: episodes ? { episodes } : { id: Number(endpoint.split("/")[2]), name: "Show", originalLanguage: "eng" } };
      },
      set: () => {},
    };
    const { fetch } = mockFetch([LOGIN]);
    const c = client(fetch, { cache });
    const found = await Promise.all(
      Array.from({ length: count * 2 }, (_, i) => c.getEpisodeByAirDate(1 + (i % 2), date(i >> 1))),
    );
    expect(found.map((e) => e?.title)).toEqual(
      found.map((_, i) => `Show ${1 + (i % 2)} day ${(i >> 1) + 1}`),
    );
    // Per show: two single-date listings and the whole one, then one read per episode returned.
    expect(reads).toBeLessThanOrEqual(2 * (3 * count + count));
  });

  it("asks for the whole listing again after it failed", async () => {
    let whole = 0;
    const official = [{ id: 1, seasonNumber: 1, number: 1, name: "Day", aired: "2024-03-10" }];
    const { fetch } = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: { json: { data: { id: 100, name: "Show", originalLanguage: "eng" } } } },
      {
        path: "/v4/series/100/episodes/official",
        reply: (r) => {
          if (queryOf(r).airDate === undefined && ++whole === 1) return { status: 503 };
          return { json: { data: { episodes: official } } };
        },
      },
    ]);
    const c = client(fetch);
    await c.getEpisodeByAirDate(100, "2024-03-01");
    await c.getEpisodeByAirDate(100, "2024-03-02");
    expect(await c.getEpisodeByAirDate(100, "2024-03-10")).toBeUndefined();
    expect((await c.getEpisodeByAirDate(100, "2024-03-10"))?.title).toBe("Day");
    expect(whole).toBe(2);
  });

  it("maps an absolute number through absoluteNumber in the aired listing", async () => {
    const official = [...season(1, 3, 1000, 1), ...season(2, 3, 2000, 4)];
    const { fetch, requests } = tvdb({ listings: { official } });
    expect(await client(fetch).getEpisodeByAbsoluteNumber(100, 5)).toMatchObject({
      season: 2,
      episode: 2,
      absoluteNumber: 5,
      title: "S2E2",
    });
    expect(paths(requests)).toContain("/v4/series/100/episodes/official?page=0");
  });

  it("falls back to the absolute listing, by id, when the aired listing has no absolute numbers", async () => {
    const official = [...season(1, 3), ...season(2, 3)];
    const absolute = [{ id: 2001, seasonNumber: 1, number: 4 }];
    const { fetch } = tvdb({ listings: { official, absolute } });
    expect(await client(fetch).getEpisodeByAbsoluteNumber(100, 4)).toMatchObject({
      season: 2,
      episode: 1,
      absoluteNumber: 4,
    });
  });

  it.each([undefined, null, ""])("never joins two episodes with missing IDs (%s)", async (id) => {
    const series = "/v4/series/100";
    const { fetch } = mockFetch([
      LOGIN,
      { path: series, reply: { json: { data: { id: 100, originalLanguage: "eng" } } } },
      {
        path: series + "/episodes/official",
        reply: { json: { data: { episodes: [{ id, seasonNumber: 4, number: 2, name: "Unrelated" }] } } },
      },
      {
        path: series + "/episodes/absolute",
        reply: { json: { data: { episodes: [{ id, seasonNumber: 1, number: 27 }] } } },
      },
    ]);
    expect(await client(fetch).getEpisodeByAbsoluteNumber(100, 27)).toBeUndefined();
  });

  it("names an absolute number in DVD order when that is the order", async () => {
    const official = [...season(1, 2, 1000, 1)];
    const dvd = [
      { id: 1002, seasonNumber: 1, number: 1, absoluteNumber: 2, name: "Second" },
      { id: 1001, seasonNumber: 1, number: 2, absoluteNumber: 1, name: "First" },
    ];
    const { fetch } = tvdb({ listings: { official, dvd } });
    expect(await client(fetch, { episodeOrder: "dvd" }).getEpisodeByAbsoluteNumber(100, 2)).toMatchObject({
      season: 1,
      episode: 1,
      title: "Second",
    });
  });
});

describe("TVDB translations", () => {
  const official: Ep[] = [
    { id: 11, seasonNumber: 1, number: 1, name: "Original One", nameTranslations: ["jpn", "eng", "deu"] },
    { id: 12, seasonNumber: 1, number: 2, name: "Original Two", nameTranslations: ["jpn", "eng"] },
    { id: 13, seasonNumber: 1, number: 3, name: "Original Three", nameTranslations: ["jpn"] },
  ];
  const anime = { originalLanguage: "jpn", name: "進撃の巨人", nameTranslations: ["jpn", "eng", "deu"] };
  const episodeNames = {
    eng: { 11: "English One", 12: "English Two" },
    deu: { 11: "Deutsch Eins" },
  };
  const seriesNames = { eng: "Attack on Titan", deu: "Attack on Titan (DE)" };

  it("uses the translation in the chosen language", async () => {
    const { fetch, requests } = tvdb({ series: anime, listings: { official }, episodeNames, seriesNames });
    const episode = await client(fetch, { language: "de-DE" }).getEpisode(100, 1, 1);
    expect(episode?.show.title).toBe("Attack on Titan (DE)");
    expect(episode?.show.originalTitle).toBe("進撃の巨人");
    expect(episode?.title).toBe("Deutsch Eins");
    expect(paths(requests)).toContain("/v4/series/100/translations/deu");
    expect(paths(requests)).toContain("/v4/series/100/episodes/official/deu?page=0");
  });

  it("falls back to English, then the original name, never to an empty title", async () => {
    const { fetch } = tvdb({ series: anime, listings: { official }, episodeNames, seriesNames });
    const c = client(fetch, { language: "de-DE" });
    expect((await c.getEpisode(100, 1, 2))?.title).toBe("English Two");
    expect((await c.getEpisode(100, 1, 3))?.title).toBe("Original Three");
    const untitled = tvdb({
      series: anime,
      listings: { official: [{ id: 14, seasonNumber: 1, number: 4, name: null, nameTranslations: [] }] },
    });
    expect((await client(untitled.fetch, { language: "de-DE" }).getEpisode(100, 1, 4))?.title).toBe("Episode 4");
  });

  it("skips languages the record does not list, and the original language", async () => {
    const { fetch, requests } = tvdb({ series: anime, listings: { official }, episodeNames, seriesNames });
    // English user, Japanese show: the English translation, no German requests.
    const episode = await client(fetch).getEpisode(100, 1, 3);
    expect(episode?.show.title).toBe("Attack on Titan");
    expect(episode?.title).toBe("Original Three");
    expect(paths(requests).some((p) => p.includes("/deu"))).toBe(false);
    expect(paths(requests).some((p) => p.includes("/episodes/official/eng"))).toBe(false);
  });

  it("sends no translation requests when the show is already in the chosen language", async () => {
    const { fetch, requests } = tvdb({ listings: { official: season(1, 2) } });
    await client(fetch).getEpisode(100, 1, 1);
    expect(paths(requests).some((p) => p.includes("translations") || /official\/\w+/.test(p))).toBe(false);
  });

  it("fetches the translated listing once for all episodes of a show", async () => {
    const { fetch, requests } = tvdb({ series: anime, listings: { official }, episodeNames, seriesNames });
    const c = client(fetch, { language: "en-US" });
    const pair = await Promise.all([c.getEpisode(100, 1, 1), c.getEpisode(100, 1, 2)]);
    expect(pair.map((ep) => ep?.title)).toEqual(["English One", "English Two"]);
    expect((await c.getEpisode(100, 1, 2))?.title).toBe("English Two");
    expect(paths(requests).filter((p) => p.includes("/episodes/official/eng"))).toHaveLength(1);
    expect(paths(requests).filter((p) => p.includes("/series/100/translations/eng"))).toHaveLength(1);
  });

  it("uses each episode's translation record when the translated listing has no episodes", async () => {
    const { fetch, requests } = tvdb({
      series: anime,
      listings: { official },
      episodeNames,
      seriesNames,
      translatedListings: false,
    });
    expect((await client(fetch, { language: "de-DE" }).getEpisode(100, 1, 1))?.title).toBe("Deutsch Eins");
    expect(paths(requests)).toContain("/v4/episodes/11/translations/deu");
  });

  it("does not assign an unrelated translation to an episode without an ID", async () => {
    const { fetch } = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: { json: { data: { id: 100, originalLanguage: "eng" } } } },
      {
        path: "/v4/series/100/episodes/official",
        reply: { json: { data: { episodes: [{ seasonNumber: 1, number: 1, name: "Original" }] } } },
      },
      {
        path: "/v4/series/100/episodes/official/deu",
        reply: { json: { data: { episodes: [{ seasonNumber: 1, number: 2, name: "Unrelated" }] } } },
      },
    ]);
    expect((await client(fetch, { language: "de-DE" }).getEpisode(100, 1, 1))?.title).toBe("Original");
  });

  it("falls back for a failed or empty translated listing and retries only failures", async () => {
    let calls = 0;
    const { fetch, requests } = mockFetch([
      LOGIN,
      { path: "/v4/series/100", reply: { json: { data: { id: 100, originalLanguage: "eng" } } } },
      { path: "/v4/series/100/episodes/official", reply: { json: { data: { episodes: official } } } },
      {
        path: "/v4/series/100/episodes/official/deu",
        reply: () => ++calls === 1 ? { status: 503 } : { json: { data: { episodes: [] } } },
      },
      { path: "/v4/episodes/11/translations/deu", reply: { json: { data: { name: "Deutsch Eins" } } } },
    ]);
    const c = client(fetch, { language: "de-DE" });
    for (let i = 0; i < 3; i++) {
      expect((await c.getEpisode(100, 1, 1))?.title).toBe("Deutsch Eins");
    }
    expect(calls).toBe(2);
    expect(paths(requests).filter((p) => p === "/v4/episodes/11/translations/deu")).toHaveLength(1);
  });

  it("uses search result translations for show names", async () => {
    const { fetch } = mockFetch([
      LOGIN,
      {
        path: "/v4/search",
        reply: {
          json: {
            data: [
              { tvdb_id: "1", name: "進撃の巨人", translations: { eng: "Attack on Titan", deu: "Angriff" } },
              { tvdb_id: "2", name: "Plain" },
            ],
          },
        },
      },
    ]);
    const [german, plain] = await client(fetch, { language: "de-DE" }).searchShow("x");
    expect(german).toMatchObject({ title: "Angriff", originalTitle: "進撃の巨人" });
    expect(plain).toMatchObject({ title: "Plain" });
    const [english] = await client(fetch, { language: "pt-BR" }).searchShow("x");
    expect(english?.title).toBe("Attack on Titan");
  });
});

describe("TVDB cache keys by language", () => {
  it("keeps translated responses apart from each other in the file cache", async () => {
    const cache = testCache();
    const anime = { originalLanguage: "jpn", nameTranslations: ["eng", "deu", "fra"] };
    const first = tvdb({ series: anime, listings: {}, seriesNames: { deu: "DE", fra: "FR" } });
    expect((await client(first.fetch, { cache, language: "de-DE" }).getShow(100))?.title).toBe("DE");
    const second = tvdb({ series: anime, listings: {}, seriesNames: { deu: "DE", fra: "FR" } });
    expect((await client(second.fetch, { cache, language: "fr-FR" }).getShow(100))?.title).toBe("FR");
    expect(paths(second.requests)).toContain("/v4/series/100/translations/fra");
  });
});
