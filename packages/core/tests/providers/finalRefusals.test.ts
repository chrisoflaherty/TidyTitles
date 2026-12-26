/**
 * Answers that are final for a run (a refused API key, a season TMDB does
 * not have) are asked for once; anything that might pass is asked again.
 * Counts requests against scripted services.
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigService, createDefaultSettings } from "../../src/config";
import { AuthenticationError } from "../../src/errors";
import { TMDBClient } from "../../src/providers/tmdb";
import { TVDBClient } from "../../src/providers/tvdb";
import type { ResponseCache } from "../../src/providers/util";
import { DEFAULT_FETCH_CONCURRENCY } from "../../src/renameService";
import { RenameSession } from "../../src/session";
import { mockFetch, type MockReply, type RecordedRequest, type Route } from "./mock-fetch";
import { testCache } from "./test-cache";

const FILES = 60;
/** The files in flight before the answer is known, and those that start while its body is read. */
const FEW = 2 * DEFAULT_FETCH_CONCURRENCY;

const refused = (code: number): MockReply => ({ status: 401, json: { status_code: code, status_message: "No" } });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "final-refusals-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const movies = (count = FILES) => Array.from({ length: count }, (_, i) => path.join(dir, `Film ${1000 + i} (2001).mkv`));
const episodes = (season: number, count = FILES) =>
  Array.from({ length: count }, (_, i) => path.join(dir, `Show S0${season}E${String(i + 1).padStart(2, "0")}.mkv`));

function session(service: "tmdb" | "tvdb", routes: Route[], options: { key?: string; cache?: ResponseCache } = {}) {
  const server = mockFetch(routes);
  const settings = createDefaultSettings();
  const key = options.key ?? "key";
  if (service === "tmdb") settings.api.tmdbApiKey = key;
  else settings.api.tvdbApiKey = key;
  const run = new RenameSession(settings, {
    config: new ConfigService({ configDir: dir, cacheDir: path.join(dir, "cache") }),
    provider: service,
    fetch: server.fetch,
    cache: options.cache ?? false,
  });
  return { run, requests: server.requests };
}

const film = (r: RecordedRequest): MockReply => {
  const title = r.url.searchParams.get("query")!;
  return { json: { results: [{ id: Number(/\d+/.exec(title)![0]), title, release_date: "2001-05-04" }] } };
};

/** Every file failed exactly as it does when it asks for itself. */
function expectAuthErrors(operations: Awaited<ReturnType<RenameSession["plan"]>>, message: string): void {
  for (const op of operations) {
    expect(op).toMatchObject({
      status: "skipped",
      skipReason: "lookup_failed",
      lookupError: { kind: "authentication", name: "AuthenticationError", message },
    });
  }
}

describe("a TMDB key the server refuses", () => {
  it.each([7, 10])("is asked about once per run, not per file (status_code %i)", async (code) => {
    const { run, requests } = session("tmdb", [{ path: /.*/, reply: refused(code) }]);
    const operations = await run.plan(movies());
    expect(operations).toHaveLength(FILES);
    expectAuthErrors(operations, "Invalid TMDB API key");
    expect(requests.length).toBeLessThanOrEqual(FEW);
  });

  it.each<[string, MockReply]>([
    ["another status_code", refused(3)],
    ["no status_code", { status: 401, json: { status_message: "Invalid API key" } }],
    ["a body that is not JSON", { status: 401, body: "<html>7</html>" }],
    ["an empty body", { status: 401 }],
  ])("is not remembered for a 401 with %s", async (_name, reply) => {
    const { run, requests } = session("tmdb", [{ path: /.*/, reply }]);
    expectAuthErrors(await run.plan(movies()), "Invalid TMDB API key");
    expect(requests).toHaveLength(FILES);
  });

  it.each([403, 500, 503])("is not remembered for a %i, whatever the body says", async (status) => {
    const { run, requests } = session("tmdb", [{ path: /.*/, reply: { status, json: { status_code: 7 } } }]);
    const operations = await run.plan(movies());
    expect(new Set(operations.map((op) => op.lookupError?.kind))).toEqual(new Set(["provider"]));
    expect(requests).toHaveLength(FILES);
  });

  it("does not hold up a file's error for a 401 body that never ends", async () => {
    const client = new TMDBClient({
      apiKey: "key",
      fetch: async () => new Response(new ReadableStream(), { status: 401 }),
    });
    client.keyRefusal.startRun();
    await expect(client.searchMovie("Film")).rejects.toThrow("Invalid TMDB API key");
  });

  it("is not remembered once the key has worked in this run", async () => {
    let sent = 0;
    const { run, requests } = session("tmdb", [
      { path: "/3/search/movie", reply: (r) => (++sent === 1 ? film(r) : refused(7)) },
    ]);
    const operations = await run.plan(movies());
    expect(operations.filter((op) => op.status === "pending")).toHaveLength(1);
    expect(requests).toHaveLength(FILES);
  });

  it("is forgotten when a request that was already in flight succeeds", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    const { fetch, requests } = mockFetch([
      {
        path: "/3/search/movie",
        reply: async (r) => {
          const title = r.url.searchParams.get("query");
          if (title === "Film 1") await held;
          return title === "Film 2" ? refused(7) : film(r);
        },
      },
    ]);
    const client = new TMDBClient({ apiKey: "key", fetch });
    client.keyRefusal.startRun();
    const first = client.searchMovie("Film 1");
    await expect(client.searchMovie("Film 2")).rejects.toThrow(AuthenticationError);
    await expect.poll(() => client.keyRefusal.isRefused).toBe(true);
    await expect(client.searchMovie("Film 3")).rejects.toThrow("Invalid TMDB API key");
    expect(requests).toHaveLength(2);

    answer();
    await first;
    await expect(client.searchMovie("Film 3")).resolves.toHaveLength(1);
  });

  it("still uses cached answers, and stores no refusal", async () => {
    const cache = testCache();
    const known = movies(1);
    await session("tmdb", [{ path: /.*/, reply: film }], { cache }).run.plan(known);
    const stored = vi.spyOn(cache, "set");

    const { run } = session("tmdb", [{ path: /.*/, reply: refused(7) }], { cache });
    const operations = await run.plan([...movies().slice(1), ...known]);
    expectAuthErrors(operations.slice(0, -1), "Invalid TMDB API key");
    expect(operations.at(-1)).toMatchObject({ status: "pending" });
    expect(stored).not.toHaveBeenCalled();
  });

  it("is asked about again by the next run, and with a corrected key", async () => {
    const routes: Route[] = [
      { path: /.*/, reply: (r) => (r.url.searchParams.get("api_key") === "good" ? film(r) : refused(7)) },
    ];
    const bad = session("tmdb", routes, { key: "bad" });
    expectAuthErrors(await bad.run.plan(movies(2)), "Invalid TMDB API key");
    const before = bad.requests.length;
    expectAuthErrors(await bad.run.plan(movies(2)), "Invalid TMDB API key");
    expect(bad.requests.length).toBeGreaterThan(before);

    const good = session("tmdb", routes, { key: "good" });
    const operations = await good.run.plan(movies(2));
    expect(operations.map((op) => op.status)).toEqual(["pending", "pending"]);
  });

  it("is asked about again by every search made to correct a match after the run", async () => {
    let healed = false;
    const { run, requests } = session("tmdb", [{ path: /.*/, reply: (r) => (healed ? film(r) : refused(7)) }]);
    const corrector = run.corrector(await run.plan(movies()));
    const search = () => corrector.search({ mediaType: "movie", title: "Film 5" });
    const before = requests.length;
    await expect(search()).rejects.toThrow("Invalid TMDB API key");
    await expect(search()).rejects.toThrow("Invalid TMDB API key");
    expect(requests).toHaveLength(before + 2);
    healed = true;
    expect((await search()).options).toHaveLength(1);
  });
});

describe("a TVDB login the server refuses", () => {
  const login = (reply: MockReply): Route => ({ method: "POST", path: "/v4/login", reply });

  it("is tried once per run, not per file", async () => {
    const { run, requests } = session("tvdb", [login({ status: 401 })]);
    // Different shows, so no search is shared.
    const files = movies().map((file, i) => file.replace("(2001)", `S01E${String(i + 1).padStart(2, "0")}`));
    const operations = await run.plan(files);
    expect(operations).toHaveLength(FILES);
    expectAuthErrors(operations, "Invalid TVDB API key");
    expect(requests).toHaveLength(1);
  });

  it.each<[string, MockReply]>([
    ["a 403", { status: 403 }],
    ["a 429", { status: 429 }],
    ["a 500", { status: 500 }],
    ["a lost connection", new Error("ECONNRESET")],
    ["a timeout", new DOMException("timed out", "TimeoutError")],
  ])("is not remembered for %s", async (_name, reply) => {
    const { fetch, requests } = mockFetch([login(reply)]);
    const client = new TVDBClient({ apiKey: "key", fetch });
    client.keyRefusal.startRun();
    for (let i = 0; i < 3; i++) await expect(client.searchShow(`Show ${i}`)).rejects.toThrow();
    expect(requests).toHaveLength(3);
  });

  it("is not remembered for a 401 on another endpoint", async () => {
    const { fetch, requests } = mockFetch([
      login({ json: { data: { token: "t" } } }),
      { path: "/v4/search", reply: { status: 401 } },
    ]);
    const client = new TVDBClient({ apiKey: "key", fetch });
    client.keyRefusal.startRun();
    for (let i = 0; i < 3; i++) {
      await expect(client.searchShow(`Show ${i}`)).rejects.toThrow("TVDB token expired or invalid");
    }
    expect(requests.map((r) => r.url.pathname)).toEqual(["/v4/login", "/v4/search", "/v4/search", "/v4/search"]);
  });

  it("does not stop authenticate(), which always asks", async () => {
    const { fetch, requests } = mockFetch([login({ status: 401 })]);
    const client = new TVDBClient({ apiKey: "key", fetch });
    client.keyRefusal.startRun();
    for (let i = 0; i < 2; i++) await expect(client.authenticate()).rejects.toThrow("Invalid TVDB API key");
    expect(requests).toHaveLength(2);
  });
});

describe("a season TMDB does not have", () => {
  const show = (id: number) => ({ id, name: "Show", original_name: "Show", original_language: "en" });
  const listing = { episodes: [{ season_number: 2, episode_number: 1, name: "Pilot" }] };
  const seasonPath = /^\/3\/tv\/\d+\/season\/\d+$/;
  const routes = (season: MockReply): Route[] => [
    { path: "/3/search/tv", reply: { json: { results: [show(1)] } } },
    { path: /^\/3\/tv\/\d+$/, reply: (r) => ({ json: show(Number(r.url.pathname.split("/").pop())) }) },
    { path: seasonPath, reply: season },
  ];
  const seasonRequests = (requests: RecordedRequest[]) => requests.filter((r) => seasonPath.test(r.url.pathname));

  it("is asked for once per run, not per file", async () => {
    const { run, requests } = session("tmdb", routes({ status: 404, json: { status_code: 34 } }));
    const operations = await run.plan(episodes(2));
    expect(operations).toHaveLength(FILES);
    for (const op of operations) {
      expect(op).toMatchObject({ status: "skipped", skipReason: "no_match" });
      expect(op.lookupError).toBeUndefined();
    }
    expect(seasonRequests(requests)).toHaveLength(1);
  });

  it.each<[string, MockReply]>([
    ["a 429", { status: 429 }],
    ["a 500", { status: 500, json: { status_code: 34 } }],
    ["a 503", { status: 503 }],
    ["a refused key", refused(3)],
    ["a lost connection", new Error("ECONNRESET")],
    ["a timeout", new DOMException("timed out", "TimeoutError")],
    ["a malformed answer", { body: "<html>" }],
  ])("is not remembered as missing after %s", async (_name, failure) => {
    let answer = failure;
    const { fetch, requests } = mockFetch(routes(() => answer));
    const client = new TMDBClient({ apiKey: "key", fetch, rateLimitRetry: { retries: 0 } });
    // Whether a failure is an error or "no episode" is not this test's subject.
    expect(await client.getEpisode(1, 2, 1).catch(() => undefined)).toBeUndefined();
    answer = { json: listing };
    await expect(client.getEpisode(1, 2, 1)).resolves.toMatchObject({ title: "Pilot" });
    expect(seasonRequests(requests)).toHaveLength(2);
  });

  it("says nothing about another season, show, or language", async () => {
    const { fetch, requests } = mockFetch(
      routes((r) => {
        const missing = r.url.pathname === "/3/tv/1/season/1" || r.url.searchParams.get("language") === "en-US";
        // A generated name, so the English listing is asked for too.
        return missing
          ? { status: 404 }
          : { json: { episodes: [{ season_number: 2, episode_number: 1, name: "Folge 1" }] } };
      }),
    );
    const client = new TMDBClient({ apiKey: "key", fetch, language: "de-DE" });
    await expect(client.getEpisode(1, 1, 1)).resolves.toBeUndefined();
    await expect(client.getEpisode(2, 1, 1)).resolves.toMatchObject({ title: "Folge 1" });
    for (let i = 0; i < 3; i++) {
      await expect(client.getEpisode(1, 2, 1)).resolves.toMatchObject({ title: "Folge 1" });
    }
    expect(seasonRequests(requests).map((r) => `${r.url.pathname} ${r.url.searchParams.get("language")}`)).toEqual([
      "/3/tv/1/season/1 de-DE",
      "/3/tv/2/season/1 de-DE",
      "/3/tv/2/season/2 en-US",
      "/3/tv/1/season/2 de-DE",
      "/3/tv/1/season/2 en-US",
    ]);
  });

  it("is asked for again by the next run, with nothing stored", async () => {
    const cache = testCache();
    const stored = vi.spyOn(cache, "set");
    const missing = session("tmdb", routes({ status: 404 }), { cache });
    await missing.run.plan(episodes(2, 3));
    expect(stored.mock.calls.map(([, endpoint]) => endpoint).sort()).toEqual(["/search/tv", "/tv/1"]);

    const { run } = session("tmdb", routes({ json: listing }), { cache });
    expect((await run.plan(episodes(2, 1)))[0]).toMatchObject({ status: "pending" });
  });
});
