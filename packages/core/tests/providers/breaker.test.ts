import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultSettings, type Settings } from "../../src/config";
import { ConnectionBreaker, DEFAULT_OPEN_AFTER_MS } from "../../src/providers/breaker";
import type { FetchFn } from "../../src/providers/base";
import { MusicBrainzClient } from "../../src/providers/musicbrainz";
import { TMDBClient } from "../../src/providers/tmdb";
import { TVDBClient } from "../../src/providers/tvdb";
import { RenameService, type PlannedMediaFile } from "../../src/renameService";
import { RenameSession } from "../../src/session";
import { mockFetch, type MockReply } from "./mock-fetch";

const refused = (): TypeError => new TypeError("fetch failed");
const ok = (): Response => new Response("{}");

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Never answers; rejects when the request's own timeout aborts it. */
const hang: FetchFn = (_url, init) =>
  new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error));
  });

/** AbortSignal.timeout on the fake clock. */
function fakeTimeouts(): void {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}

describe("ConnectionBreaker", () => {
  let reply: () => Promise<Response>;
  let sent = 0;
  let call: () => Promise<Response>;

  beforeEach(() => {
    sent = 0;
    reply = () => Promise.reject(refused());
    const guarded = new ConnectionBreaker({ openAfterMs: 90_000 }).wrap(() => {
      sent++;
      return reply();
    });
    call = () => guarded("https://example.test/");
  });

  /** One failing request per second for `seconds`, the first at once. */
  async function failFor(seconds: number): Promise<void> {
    for (let i = 0; i <= seconds; i++) {
      if (i > 0) await vi.advanceTimersByTimeAsync(1000);
      await expect(call()).rejects.toThrow("fetch failed");
    }
  }

  it("sends every request until the outage has lasted 90 seconds", async () => {
    await failFor(89);
    expect(sent).toBe(90);
    reply = () => Promise.resolve(ok());
    expect((await call()).status).toBe(200);
  });

  it("then fails at once with the same error, and recovers through a test request", async () => {
    await failFor(90);
    const before = sent;
    for (let i = 0; i < 500; i++) await expect(call()).rejects.toThrow("fetch failed");
    expect(sent).toBe(before);

    await vi.advanceTimersByTimeAsync(5000);
    reply = () => Promise.resolve(ok());
    await call();
    await Promise.all([call(), call(), call()]);
    expect(sent).toBe(before + 4);
  });

  it("tests the connection with one request at a time", async () => {
    await failFor(90);
    const before = sent;
    await vi.advanceTimersByTimeAsync(5000);
    let fail!: (error: Error) => void;
    reply = () => new Promise((_resolve, reject) => (fail = reject));
    const probe = expect(call()).rejects.toThrow("still down");
    await expect(call()).rejects.toThrow("fetch failed");
    expect(sent).toBe(before + 1);
    fail(new TypeError("still down"));
    await probe;
    await expect(call()).rejects.toThrow("still down");
    expect(sent).toBe(before + 1);
  });

  it("never opens while some requests succeed, or on HTTP errors", async () => {
    for (let i = 1; i <= 300; i++) {
      reply = i % 3 === 0 ? () => Promise.reject(refused()) : () => Promise.resolve(ok());
      await call().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
    }
    for (const status of [404, 429, 500, 503]) {
      reply = () => Promise.resolve(new Response("", { status }));
      for (let i = 0; i < 100; i++) {
        expect((await call()).status).toBe(status);
        await vi.advanceTimersByTimeAsync(1000);
      }
    }
    expect(sent).toBe(700);
  });

  it("does not count canceled requests", async () => {
    reply = () => Promise.reject(new DOMException("canceled", "AbortError"));
    for (let i = 0; i < 200; i++) {
      await expect(call()).rejects.toThrow("canceled");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(sent).toBe(200);
  });

  it("does not count idle time or a sleeping computer as an outage", async () => {
    await expect(call()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(600_000);
    await failFor(5);
    // Asleep for an hour with a request under way.
    reply = async () => {
      vi.setSystemTime(Date.now() + 3_600_000);
      throw refused();
    };
    await expect(call()).rejects.toThrow();
    reply = () => Promise.reject(refused());
    await failFor(5);
    expect(sent).toBe(14);
  });

  it("passes the response on untouched, and a server that sent headers is reachable", async () => {
    const stalled = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }));
    reply = () => Promise.resolve(stalled);
    for (let i = 0; i <= 200; i++) {
      expect(await call()).toBe(stalled);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(sent).toBe(201);
  });
});

function createDefaultSettingsWithKeys(): Settings {
  const settings = createDefaultSettings();
  settings.api.tmdbApiKey = "k";
  settings.api.tvdbApiKey = "k";
  settings.tvProvider = "tvdb";
  return settings;
}

describe("a batch against an unreachable server", () => {
  const movieFiles = (n: number): PlannedMediaFile[] =>
    Array.from({ length: n }, (_, i) => ({
      path: `/m/Movie ${i} (2001).mkv`,
      parsedInfo: { title: `Movie ${i}`, year: 2001, mediaType: "movie" as const, rawFilename: `Movie ${i} (2001).mkv` },
    }));

  it("reports 500 movies one timeout after the limit, all as provider errors", async () => {
    fakeTimeouts();
    const mock = vi.fn(hang);
    const service = new RenameService({ movieProvider: new TMDBClient({ apiKey: "k", fetch: mock }) });
    const started = Date.now();
    const done = service.fetchMetadata(movieFiles(500)).then((files) => ({ files, ms: Date.now() - started }));
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const { files, ms } = await done;
    expect(ms).toBe(DEFAULT_OPEN_AFTER_MS + 30_000);
    expect(mock).toHaveBeenCalledTimes(6 * (DEFAULT_OPEN_AFTER_MS / 30_000 + 1));
    for (const file of files) {
      expect(file.lookupError).toEqual({
        kind: "provider",
        name: "ProviderError",
        message: "TMDB request failed: timed out after 30000 ms",
      });
    }
  });

  it("starts fresh with a new client", async () => {
    fakeTimeouts();
    const old = new TMDBClient({ apiKey: "k", fetch: hang, breaker: { openAfterMs: 90_000 } });
    const run = new RenameService({ movieProvider: old }).fetchMetadata(movieFiles(100));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await run;
    const { fetch } = mockFetch([{ path: "/3/search/movie", reply: { json: { results: [] } } }]);
    await expect(new TMDBClient({ apiKey: "k", fetch }).searchMovie("x")).resolves.toEqual([]);
  });

  it("does not let one provider's outage touch another", async () => {
    fakeTimeouts();
    const { fetch } = mockFetch([
      { method: "POST", path: "/v4/login", reply: { json: { data: { token: "t" } } } },
      { path: "/v4/search", reply: { json: { data: [] } } },
    ]);
    const { providers } = new RenameSession(createDefaultSettingsWithKeys(), {
      cache: false,
      fetch: (input, init) => (String(input).includes("themoviedb") ? hang(input, init) : fetch(input, init)),
    });
    const run = new RenameService({ movieProvider: providers.movieProvider }).fetchMetadata(movieFiles(100));
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect((await run).every((f) => f.lookupError?.kind === "provider")).toBe(true);
    await expect(providers.tvProvider.searchShow("x")).resolves.toEqual([]);
  });

  it("lets a slow but working server answer", async () => {
    fakeTimeouts();
    const slow = vi.fn<FetchFn>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      return new Response(JSON.stringify({ results: [{ id: 1, title: "Movie", release_date: "2001-01-01" }] }));
    });
    const run = new RenameService({ movieProvider: new TMDBClient({ apiKey: "k", fetch: slow }) }).fetchMetadata(
      movieFiles(60),
    );
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await run).every((f) => f.matchedMetadata !== undefined)).toBe(true);
  });

  it("keeps MusicBrainz requests a second apart, and does not space the ones it never sends", async () => {
    const starts: number[] = [];
    const client = new MusicBrainzClient({
      breaker: { openAfterMs: 90_000 },
      fetch: async () => {
        starts.push(Date.now());
        throw refused();
      },
    });
    const started = Date.now();
    let finished = 0;
    const all = Promise.allSettled(Array.from({ length: 1000 }, (_, i) => client.searchRecording(`t${i}`))).then((r) => {
      finished = Date.now();
      return r;
    });
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect((await all).every((r) => r.status === "rejected")).toBe(true);
    expect(starts).toHaveLength(91);
    expect(starts.slice(1).every((at, i) => at - starts[i]! >= 1000)).toBe(true);
    expect(finished - started).toBeLessThanOrEqual(91_000);
  });
});

describe("a dropped connection is an error, not \"not found\"", () => {
  const SHOW = { id: 1, name: "Show", first_air_date: "2010-01-01" };
  const EPISODES = { episodes: [{ season_number: 1, episode_number: 1, name: "Pilot" }] };
  /** Fails the first time, then answers. */
  const once = (json: unknown): MockReply => {
    let n = 0;
    return () => (++n === 1 ? refused() : { json });
  };

  it("TMDB: the show and season requests", async () => {
    const { fetch } = mockFetch([
      { path: "/3/tv/1", reply: once(SHOW) },
      { path: "/3/tv/1/season/1", reply: once(EPISODES) },
    ]);
    const client = new TMDBClient({ apiKey: "k", fetch });
    await expect(client.getEpisode(1, 1, 1)).rejects.toThrow("TMDB request failed");
    await expect(client.getEpisode(1, 1, 1)).rejects.toThrow("TMDB request failed");
    expect(await client.getEpisode(1, 1, 1)).toMatchObject({ title: "Pilot" });
  });

  it("TMDB: the DVD episode groups", async () => {
    const { fetch } = mockFetch([
      { path: "/3/tv/1", reply: { json: SHOW } },
      { path: "/3/tv/1/episode_groups", reply: refused() },
    ]);
    const client = new TMDBClient({ apiKey: "k", fetch, episodeOrder: "dvd" });
    await expect(client.getEpisode(1, 1, 1)).rejects.toThrow("TMDB request failed");
  });

  it("TVDB: the series and listing requests", async () => {
    const { fetch } = mockFetch([
      { method: "POST", path: "/v4/login", reply: { json: { data: { token: "t" } } } },
      { path: "/v4/series/1", reply: once({ data: { id: 1, name: "Show", originalLanguage: "eng" } }) },
      {
        path: "/v4/series/1/episodes/official",
        reply: once({ data: { episodes: [{ id: 5, seasonNumber: 1, number: 1, name: "Pilot" }] } }),
      },
    ]);
    const client = new TVDBClient({ apiKey: "k", fetch });
    await expect(client.getEpisode(1, 1, 1)).rejects.toThrow("TVDB request failed");
    await expect(client.getEpisode(1, 1, 1)).rejects.toThrow("TVDB request failed");
    expect(await client.getEpisode(1, 1, 1)).toMatchObject({ title: "Pilot" });
  });
});
