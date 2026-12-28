/** Names sent to the window while a fetch still runs. */

import { stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EARLY_NAMES_BATCH, EARLY_NAMES_MS, EarlyNames } from "../../src/main/earlyNames";
import { FakeMovieProvider, MOVIES } from "../../src/e2e/fakes";
import { EVENTS, type EarlyNamesEvent } from "../../src/shared/ipc";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

let h: Harness;
afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.__tidytitlesHeldSearches = undefined;
  await h?.cleanup();
});

const early = (harness: Harness) =>
  harness.events.filter((e) => e.channel === EVENTS.earlyNames).map((e) => e.payload as EarlyNamesEvent);
const release = () => globalThis.__tidytitlesHeldSearches!.splice(0).forEach((answer) => answer());
/** Longer than a batch takes. */
const settle = () => new Promise((resolve) => setTimeout(resolve, EARLY_NAMES_MS * 2.5));

/** A fetch that has sent its first names and still waits for "Held Film". */
async function halfway(...names: string[]) {
  h = await createHarness(KEYS_TOML);
  for (const name of ["Held.Film.2015.mkv", ...names]) await h.touch(name);
  h.controller.setOptions({ recursive: true });
  await h.controller.addPaths([h.media]);
  const sent = h.next(EVENTS.earlyNames);
  const fetching = h.controller.fetch();
  return { fetching, event: await sent };
}

describe("AppController: names found while fetching", () => {
  it("sends names by file id while another lookup hangs; files without a match are left out", async () => {
    const { fetching, event } = await halfway("Inception.2010.720p.mkv", "Unknown.Film.2021.mkv", "Broken.Show.S02E03.mkv", "Breaking.Bad.S01E01.mkv");
    const state = h.controller.getState();
    const idOf = (name: string) => state.files.find((f) => f.name === name)!.id;
    expect(event.fetchId).toBe(state.fetchId);
    expect([...event.names].sort((a, b) => a.id - b.id)).toEqual(
      [
        { id: idOf("Breaking.Bad.S01E01.mkv"), destination: path.join(h.media, "Breaking Bad - S01E01 - Pilot.mkv"), kind: "tv" },
        { id: idOf("Inception.2010.720p.mkv"), destination: path.join(h.media, "Inception (2010).mkv"), kind: "movie" },
      ].sort((a, b) => a.id - b.id),
    );
    release();
    expect((await fetching).kind).toBe("done");
  });

  it("keeps early names out of the plan: nothing can be renamed or corrected from them", async () => {
    const { fetching } = await halfway("Inception.2010.mkv");
    const state = h.controller.getState();
    expect(state).toMatchObject({ busy: "fetching", plan: "none", operations: null });
    const id = state.files.find((f) => f.name === "Inception.2010.mkv")!.id;
    expect(await h.controller.rename()).toEqual({ kind: "busy" });
    expect(h.controller.getMatchContext(id)).toEqual({ kind: "unavailable" });
    expect(await h.controller.searchMatches(id, { mediaType: "movie", title: "x" })).toEqual({ kind: "unavailable" });
    expect(await h.controller.clearMatch(id)).toEqual({ kind: "unavailable" });
    expect(await h.controller.setFileName(id, "x")).toEqual({ kind: "unavailable" });
    h.controller.removeFiles([id]);
    expect(h.controller.getState().files).toHaveLength(2);
    release();
    await fetching;
  });

  it("lets the plan decide about duplicates, as without early names", async () => {
    const { fetching, event } = await halfway("a/Inception.2010.mkv", "Inception.2010.720p.mkv", "Inception.2010.1080p.mkv");
    expect(event.names).toHaveLength(3);
    release();
    await fetching;
    const operations = h.controller.getState().operations!;
    expect(operations.filter((op) => op.skipReason === "duplicate_destination")).toHaveLength(1);
    expect(operations.filter((op) => op.status === "pending")).toHaveLength(3);
  });

  it("sends nothing after a cancel, and the next fetch has its own id", async () => {
    const { fetching, event } = await halfway("Inception.2010.mkv");
    h.controller.cancelFetch();
    expect((await fetching).kind).toBe("canceled");
    release();
    await settle();
    expect(early(h)).toHaveLength(1);
    expect(h.controller.getState()).toMatchObject({ busy: null, plan: "none", operations: null });

    const next = h.next(EVENTS.earlyNames);
    const second = h.controller.fetch();
    expect((await next).fetchId).toBeGreaterThan(event.fetchId);
    release();
    await second;
  });

  it("sends nothing after the fetch ended, even when the last names were still waiting", async () => {
    h = await createHarness(KEYS_TOML);
    await h.touch("Inception.2010.mkv");
    await h.controller.addPaths([h.media]);
    expect((await h.controller.fetch()).kind).toBe("done");
    await settle();
    expect(early(h)).toEqual([]);
  });

  it("sends nothing after the fetch failed", async () => {
    // The output folder is gone: planning fails after the lookups.
    h = await createHarness(`${KEYS_TOML}[output]\nmovie = "/does/not/exist"\n`);
    await h.touch("Inception.2010.mkv");
    await h.controller.addPaths([h.media]);
    expect((await h.controller.fetch()).kind).toBe("error");
    await settle();
    expect(early(h)).toEqual([]);
  });

  it("asks the same questions in the same order while names arrive", async () => {
    vi.spyOn(FakeMovieProvider.prototype, "searchMovie").mockImplementation(async (title) => {
      if (title === "Inception") return MOVIES.inception!;
      // Later files answer first; each has its own list of options.
      await new Promise((resolve) => setTimeout(resolve, title === "Film A" ? 60 : 5));
      return MOVIES["the matrix"]!.map((m) => ({ ...m, id: m.id + title.charCodeAt(5) }));
    });
    h = await createHarness(KEYS_TOML);
    for (const name of ["Film.A.2001.mkv", "Film.B.2001.mkv", "Film.C.2001.mkv", "Inception.2010.mkv"]) await h.touch(name);
    await h.controller.addPaths([h.media]);
    const asked: string[] = [];
    let request = h.next(EVENTS.selectionRequest);
    const names = h.next(EVENTS.earlyNames);
    const fetching = h.controller.fetch();
    for (let i = 0; i < 3; i++) {
      const { id, filename } = await request;
      asked.push(filename);
      // Names arrive while the first question is still open.
      if (i === 0) expect((await names).names).toHaveLength(1);
      request = h.next(EVENTS.selectionRequest);
      h.controller.answerSelection(id, 0);
    }
    expect((await fetching).kind).toBe("done");
    expect(asked).toEqual(["Film.A.2001.mkv", "Film.B.2001.mkv", "Film.C.2001.mkv"]);
  });

  it("does not send names for watch-folder batches", async () => {
    h = await createHarness(`${KEYS_TOML}[watch]\nenabled = true\nmode = "automatic"\n`);
    const ready = await Promise.all(
      ["Inception.2010.mkv", "Held.Film.2015.mkv"].map(async (name) => {
        const file = await h.touch(name);
        const s = await stat(file, { bigint: true });
        return { path: file, identity: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` };
      }),
    );
    const batch = h.controller.runWatchBatch(ready);
    await vi.waitFor(() => expect(globalThis.__tidytitlesHeldSearches).toHaveLength(1), 5_000);
    await settle();
    release();
    expect((await batch)?.outcomes).toHaveLength(2);
    expect(early(h)).toEqual([]);
  });
});

describe("EarlyNames", () => {
  const file = { path: "/m/a.mkv", parsedInfo: {} as never, matchedMetadata: MOVIES.inception![0]! };

  it("sends many files in one batch, and at most one batch per interval", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const destinations = vi.fn(async (files: readonly unknown[]) => files.map(() => "/m/b.mkv"));
      const names = new EarlyNames({ destinations, send });
      for (let i = 0; i < 1_000; i++) {
        names.add(i, file);
        await vi.advanceTimersByTimeAsync(1);
      }
      names.close();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(send.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(send.mock.calls.length).toBeLessThanOrEqual(1_000 / EARLY_NAMES_MS);
      expect(destinations).toHaveBeenCalledTimes(send.mock.calls.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a bounded number of files per batch, in the order they were found", async () => {
    vi.useFakeTimers();
    try {
      const sent: number[][] = [];
      const names = new EarlyNames({
        destinations: async (files) => files.map(() => "/m/b.mkv"),
        send: (batch) => void sent.push(batch.map(({ id }) => id)),
      });
      const ids = Array.from({ length: EARLY_NAMES_BATCH * 2 + 1 }, (_, i) => i);
      for (const id of ids) names.add(id, file);
      await vi.advanceTimersByTimeAsync(EARLY_NAMES_MS);
      expect(sent.map((batch) => batch.length)).toEqual([EARLY_NAMES_BATCH]);
      await vi.advanceTimersByTimeAsync(EARLY_NAMES_MS * 5);
      expect(sent.map((batch) => batch.length)).toEqual([EARLY_NAMES_BATCH, EARLY_NAMES_BATCH, 1]);
      expect(sent.flat()).toEqual(ids);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on after a batch that could not be named, and drops one that was closed meanwhile", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      let answer!: (names: string[]) => void;
      const destinations = vi
        .fn<(files: readonly unknown[]) => Promise<string[]>>()
        .mockRejectedValueOnce(new Error("template"))
        .mockResolvedValueOnce(["/m/b.mkv"])
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const names = new EarlyNames({ destinations, send });
      for (let i = 1; i <= 3; i++) {
        names.add(i, file);
        await vi.advanceTimersByTimeAsync(EARLY_NAMES_MS);
      }
      names.close();
      answer(["/m/c.mkv"]);
      await vi.runAllTimersAsync();
      expect(send.mock.calls).toEqual([[[{ id: 2, destination: "/m/b.mkv", kind: "movie" }]]]);
    } finally {
      vi.useRealTimers();
    }
  });
});
