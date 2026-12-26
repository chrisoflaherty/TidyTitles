/**
 * The desktop watch manager with the real controller and fake providers,
 * real files in a temp folder, no file-system events, and a fake clock for
 * the watcher (changes are found by rescanning).
 */

import { readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeWatchFileSystem, type Settings, type WatchClock, type WatchFileSystem, type WatchMode } from "@tidytitles/core";
import { watchNotification } from "../../src/main/taskFeedback";
import { WATCH_BATCH_SIZE, WatchManager } from "../../src/main/watchManager";
import { EVENTS, type WatchViewState } from "../../src/shared/ipc";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

const noEvents: WatchFileSystem = { ...nodeWatchFileSystem, watch: () => ({ close() {} }) };

class StepClock implements WatchClock {
  time = Date.now();
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private id = 1;
  now() {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number) {
    const t = { id: this.id++, at: this.time + ms, fn };
    this.timers.push(t);
    return t.id;
  }
  clearTimeout(handle: unknown) {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }
  /** Advance in 500 ms steps, letting real file operations finish. */
  async run(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      this.time += 500;
      const due = this.timers.filter((t) => t.at <= this.time);
      this.timers = this.timers.filter((t) => t.at > this.time);
      for (const t of due) t.fn();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

let h: Harness;
let manager: WatchManager | undefined;
afterEach(async () => {
  manager?.dispose();
  manager = undefined;
  await h?.cleanup();
});

interface Setup {
  mode?: WatchMode;
  enabled?: boolean;
  existing?: string[];
  fs?: WatchFileSystem;
  /** Do not wait until the folders are listed. */
  listing?: boolean;
}

/** Real files, but the listing of `folder` answers only after `release` (a slow or hanging share). */
function slowFs(folder: string) {
  let release = () => {};
  let wait: Promise<void>;
  const hold = () => {
    wait = new Promise<void>((resolve) => (release = resolve));
  };
  hold();
  const open = new Set<string>();
  const fs: WatchFileSystem = {
    ...nodeWatchFileSystem,
    async readdir(dir) {
      if (path.basename(dir) === folder) await wait;
      return nodeWatchFileSystem.readdir(dir);
    },
    watch(dir) {
      open.add(dir);
      return { close: () => void open.delete(dir) };
    },
  };
  return { fs, hold, release: () => release(), open };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

async function setup(options: Setup = {}) {
  h = await createHarness(KEYS_TOML);
  for (const name of options.existing ?? []) await h.touch(name);
  const settings = await h.config.load();
  settings.watch = { enabled: options.enabled ?? true, folders: [h.media], recursive: true, mode: options.mode ?? "review", settleSeconds: 3 };
  await h.config.save(settings);
  await h.controller.init();
  const clock = new StepClock();
  const states: WatchViewState[] = [];
  const finished: { renamed: number; review: number }[] = [];
  manager = new WatchManager({
    controller: h.controller,
    emit: (s) => states.push(s),
    finished: (s) => finished.push(s),
    fs: options.fs ?? noEvents,
    clock,
    timings: { rescanMs: 1_000, pollingRescanMs: 1_000, checkMs: 500 },
  });
  const applied = manager.apply();
  if (options.listing) await tick();
  else await applied;
  return { manager, clock, states, finished, applied };
}

async function saveWatch(watch: Partial<Settings["watch"]>) {
  const { settings } = await h.controller.getSettingsPayload();
  expect(await h.controller.saveSettings({ ...settings, watch: { ...settings.watch, ...watch } })).toMatchObject({ ok: true });
}

const names = async () => (await readdir(h.media)).sort();

describe("WatchManager", () => {
  it("in review mode adds new files to the list and fetches, renaming nothing", async () => {
    const { manager, clock, finished } = await setup();
    expect(manager.getState()).toMatchObject({ enabled: true, paused: false, mode: "review", waiting: 0 });
    await writeFile(path.join(h.media, "Inception.2010.mkv"), "x");
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);

    expect(await manager.take(false)).toEqual({ kind: "busy" }); // a dialog is open: it waits
    expect(manager.getState().waiting).toBe(1);

    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 0, review: 1 });
    const state = h.controller.getState();
    expect(state.files.map((f) => f.name)).toEqual(["Inception.2010.mkv"]);
    expect(state.plan).toBe("planned");
    expect(state.operations![0]!.status).toBe("pending");
    expect(await names()).toEqual(["Inception.2010.mkv"]);
    expect(finished).toEqual([{ renamed: 0, review: 1 }]);
    expect(manager.getActivity()[0]).toMatchObject({ kind: "review", reason: "review_mode" });

    // Renamed by the user from the list: not picked up again.
    const outcome = await h.controller.rename();
    expect(outcome.kind).toBe("done");
    await manager.noteRenamed(h.controller.getState().operations);
    expect(await names()).toEqual(["Inception (2010).mkv"]);
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(0);
    expect(manager.getState().arriving).toBe(0);
  });

  it("in automatic mode renames only unambiguous files and lists the rest for review", async () => {
    const { manager, clock, finished } = await setup({ mode: "automatic" });
    await writeFile(path.join(h.media, "Inception.2010.mkv"), "x");
    await writeFile(path.join(h.media, "The.Matrix.mkv"), "m");
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(2);

    // The Matrix has three results: the review fetch asks the user.
    const question = h.next(EVENTS.selectionRequest);
    const taking = manager.take(true);
    const request = await question;
    expect(request.filename).toBe("The.Matrix.mkv");
    h.controller.answerSelection(request.id, null);
    expect(await taking).toEqual({ kind: "done", renamed: 1, review: 1 });

    expect(await names()).toEqual(["Inception (2010).mkv", "The.Matrix.mkv"]);
    expect(h.controller.getState().files.map((f) => f.name)).toEqual(["The.Matrix.mkv"]);
    expect(h.controller.getState().lastRename).toMatchObject({ operations: 1 });
    expect(finished).toEqual([{ renamed: 1, review: 1 }]);
    const activity = manager.getActivity();
    expect(activity.find((e) => e.kind === "renamed")).toMatchObject({ path: path.join(h.media, "Inception.2010.mkv") });
    expect(activity.find((e) => e.kind === "review")).toMatchObject({ reason: "several_matches" });
    expect(manager.getState().totals).toMatchObject({ renamed: 1, review: 1 });

    // The renamed file is never picked up again; neither is it after undo.
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(0);
    await h.controller.undo();
    expect(await names()).toEqual(["Inception.2010.mkv", "The.Matrix.mkv"]);
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(0);
  });

  it.each(["review", "automatic"] as const)("keeps answers and typed names when the next file arrives in %s mode", async (mode) => {
    const { manager, clock } = await setup({ mode });
    await h.touch("The.Matrix.mkv");
    await clock.run(6_000);
    const question = h.next(EVENTS.selectionRequest);
    const taking = manager.take(true);
    h.controller.answerSelection((await question).id, 1);
    await taking;
    await h.controller.setFileName(h.controller.getState().files[0]!.id, "Mine");

    // No match: automatic mode leaves it for review too.
    await h.touch("Unknown.Film.mkv");
    await clock.run(6_000);
    expect(await manager.take(true)).toMatchObject({ kind: "done", review: 1 });
    const { files, operations } = h.controller.getState();
    expect(files.map((f) => f.name)).toEqual(["The.Matrix.mkv", "Unknown.Film.mkv"]);
    expect(operations!.map((op) => path.basename(op.destination))).toEqual(["Mine.mkv", "Unknown.Film.mkv"]);
    expect(h.events.filter((e) => e.channel === EVENTS.selectionRequest)).toHaveLength(1);
  });

  it.each(["review", "automatic"] as const)("reports files excluded by the media filter in %s mode", async (mode) => {
    const { manager, clock, finished } = await setup({ mode });
    h.controller.setOptions({ mediaType: "music" });
    const movie = await h.touch("The.Matrix.mkv");
    await clock.run(6_000);
    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 0, review: 0 });
    expect(h.controller.getState().files).toHaveLength(0);
    expect(manager.getActivity()[0]).toMatchObject({ kind: "skipped", path: movie, text: expect.stringContaining("filter") });
    expect(manager.getActivity().some((entry) => entry.kind === "review")).toBe(false);
    expect(manager.getState().totals).toEqual({ renamed: 0, review: 0, skipped: 1 });
    expect(finished).toEqual([]);
  });

  it("leaves the next automatic batch queued when paused during a batch", async () => {
    const { manager, clock } = await setup({ mode: "automatic" });
    await Promise.all(Array.from({ length: WATCH_BATCH_SIZE + 1 }, (_, i) => h.touch(`Movie.${i}.mkv`)));
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(WATCH_BATCH_SIZE + 1);
    const run = vi.spyOn(h.controller, "runWatchBatch").mockImplementation(async (files) => {
      await manager.setPaused(true);
      return {
        outcomes: files.map(({ path }) => ({ path, result: "gone" as const })),
        operations: [], historySaved: 0, coverArt: [],
      };
    });
    await manager.take(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(manager.getState()).toMatchObject({ paused: true, waiting: 1 });
    await manager.setPaused(false);
    await manager.take(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(manager.getState().waiting).toBe(0);
  });

  it.each(["review", "off"] as const)("honors an external switch to %s while a file waits", async (choice) => {
    const { manager, clock } = await setup({ mode: "automatic" });
    await h.touch("Inception.2010.mkv");
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);
    const settings = await h.config.load();
    if (choice === "off") settings.watch.enabled = false;
    else settings.watch.mode = "review";
    await h.config.save(settings);
    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 0, review: choice === "review" ? 1 : 0 });
    expect(await names()).toEqual(["Inception.2010.mkv"]);
    expect(manager.getState()).toMatchObject({ enabled: choice !== "off", waiting: 0 });
  });

  it("reports an automatic move when history fails and never queues it for retry", async () => {
    const { manager, clock, finished } = await setup({ mode: "automatic" });
    vi.spyOn(h.config, "saveHistory").mockRejectedValueOnce(new Error("disk full"));
    await h.touch("Inception.2010.mkv");
    await clock.run(6_000);
    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 1, review: 0 });
    expect(finished).toEqual([{ renamed: 1, review: 0 }]);
    expect(manager.getActivity()[0]).toMatchObject({ kind: "renamed", text: expect.stringContaining("disk full") });
    expect(h.controller.getState()).toMatchObject({ lastRename: null, status: { tone: "warning" } });
    expect(await names()).toEqual(["Inception (2010).mkv"]);
    await clock.run(6_000);
    expect(manager.getState()).toMatchObject({ waiting: 0, retrying: 0 });
  });

  it("leaves files present at start alone until asked", async () => {
    const { manager, clock } = await setup({ existing: ["Inception.2010.mkv"] });
    await clock.run(10_000);
    expect(manager.getState()).toMatchObject({ existing: 1, waiting: 0 });
    expect(manager.processExisting()).toBe(1);
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);
  });

  it("does not take files while the app is busy", async () => {
    const { manager, clock } = await setup();
    await writeFile(path.join(h.media, "Inception.2010.mkv"), "x");
    await clock.run(6_000);
    await h.touch("other/Alien.1979.mkv");
    const adding = h.controller.addPaths([path.join(h.media, "other")]);
    expect(await manager.take(true)).toEqual({ kind: "busy" });
    await adding;
    expect(manager.getState().waiting).toBe(1);
  });

  it("keeps automatic arrivals waiting while cover art of a rename downloads", async () => {
    const { manager, clock } = await setup({ mode: "automatic" });
    await h.touch("Inception.2010.mkv");
    await clock.run(6_000);
    const downloading = vi.spyOn(h.controller, "isDownloadingCoverArt", "get").mockReturnValue(true);
    expect(await manager.take(true)).toEqual({ kind: "busy" });
    expect(manager.getState().waiting).toBe(1);
    downloading.mockRestore();
    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 1, review: 0 });
  });

  it("pauses and resumes; files that arrived meanwhile are picked up on resume", async () => {
    const { manager, clock } = await setup();
    await manager.setPaused(true);
    expect(manager.getState().paused).toBe(true);
    await writeFile(path.join(h.media, "Inception.2010.mkv"), "x");
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(0);
    await manager.setPaused(false);
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);
  });

  it("rejects relative roots loaded outside the settings dialog", async () => {
    const { manager } = await setup();
    h.controller.currentSettings.watch.folders = ["incoming", h.media];
    await manager.apply();
    expect(manager.getState()).toMatchObject({ enabled: false, folders: [] });
    expect(manager.getActivity()[0]).toMatchObject({ kind: "folder", path: "incoming", text: expect.stringContaining("absolute") });
  });

  it("stops watching when turned off in the settings", async () => {
    const { manager, clock } = await setup();
    const settings = await h.config.load();
    await h.controller.saveSettings({ ...(await h.controller.getSettingsPayload()).settings, watch: { ...settings.watch, enabled: false } });
    await manager.apply();
    expect(manager.getState().enabled).toBe(false);
    await writeFile(path.join(h.media, "Inception.2010.mkv"), "x");
    await clock.run(10_000);
    expect(manager.getState().waiting).toBe(0);
  });

  it("does not take a file that became a temporary name again", async () => {
    const { manager, clock } = await setup({ mode: "automatic" });
    await writeFile(path.join(h.media, "Inception.2010.mkv.part"), "x");
    await clock.run(10_000);
    expect(manager.getState()).toMatchObject({ waiting: 0, temporary: 1 });
    await rename(path.join(h.media, "Inception.2010.mkv.part"), path.join(h.media, "Inception.2010.mkv"));
    await clock.run(6_000);
    expect(manager.getState()).toMatchObject({ waiting: 1, temporary: 0 });
    await rename(path.join(h.media, "Inception.2010.mkv"), path.join(h.media, "Inception.2010.mkv.part"));
    expect(await manager.take(true)).toEqual({ kind: "done", renamed: 0, review: 0 });
    await clock.run(6_000);
    expect(manager.getState()).toMatchObject({ waiting: 0, temporary: 1 });
    expect(await names()).toEqual(["Inception.2010.mkv.part"]);
    expect(await h.config.loadHistory()).toEqual([]);
  });
});

describe("WatchManager while the folders are still being listed", () => {
  it("shows the listing, offers no partial count, and tells the window when it is done", async () => {
    const slow = slowFs("slow");
    const { manager, states, applied } = await setup({ existing: ["Inception.2010.mkv", "slow/Alien.1979.mkv"], fs: slow.fs, listing: true });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(states.at(-1)).toMatchObject({ enabled: true, existing: 0, folders: [{ status: "ok", scanning: true }] });
    expect(manager.processExisting()).toBe(0);
    slow.release();
    await applied;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(states.at(-1)).toMatchObject({ existing: 2, folders: [{ status: "ok", existing: 2 }] });
    expect(states.at(-1)!.folders[0]!.scanning).toBeUndefined();
    expect(manager.processExisting()).toBe(2);
  });

  it("waits for a quick listing, but not for a slow one", async () => {
    const slow = slowFs("slow");
    const { manager, applied } = await setup({ existing: ["Inception.2010.mkv", "slow/Alien.1979.mkv"], fs: slow.fs, listing: true });
    slow.release();
    await applied;
    await saveWatch({ settleSeconds: 4 });
    await manager.applyWithin(60_000); // resolves as soon as the folders are listed
    expect(manager.getState()).toMatchObject({ existing: 2 });
    slow.hold();
    await saveWatch({ settleSeconds: 5 });
    await manager.applyWithin(20);
    expect(manager.getState()).toMatchObject({ existing: 0, folders: [{ scanning: true }] });
    slow.release();
    await tick();
    expect(manager.getState()).toMatchObject({ existing: 2 });
  });

  it("ends in the last settings when they change during the listing", async () => {
    const slow = slowFs("slow");
    const { manager, clock } = await setup({ existing: ["slow/Alien.1979.mkv", "fast/Inception.2010.mkv"], fs: slow.fs, listing: true });
    const fast = path.join(h.media, "fast");
    await saveWatch({ folders: [path.join(h.media, "slow")] });
    const second = manager.apply();
    await saveWatch({ folders: [fast] });
    const third = manager.apply();
    await third;
    slow.release();
    await second;
    await tick();
    expect(manager.getState().folders).toEqual([{ folder: fast, status: "ok", existing: 1, polling: false }]);
    expect([...slow.open]).toEqual([fast]);
    expect(manager.getActivity().map((e) => e.text)).toEqual(["Watching 1 folder; 1 file already there left alone"]);
    // Only the last folder is watched.
    await h.touch("slow/The.Matrix.mkv");
    await clock.run(6_000);
    expect(manager.getState()).toMatchObject({ waiting: 0, arriving: 0 });
  });

  it("stays off when turned off during the listing, and leaves nothing behind after quitting", async () => {
    const slow = slowFs("slow");
    const { manager, applied, states } = await setup({ existing: ["slow/Alien.1979.mkv"], fs: slow.fs, listing: true });
    await saveWatch({ enabled: false });
    await manager.apply();
    expect(manager.getState()).toMatchObject({ enabled: false, folders: [], existing: 0 });
    await saveWatch({ enabled: true });
    const again = manager.apply();
    await tick();
    manager.dispose();
    const pushed = states.length;
    slow.release();
    await Promise.all([applied, again]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(slow.open.size).toBe(0);
    expect(manager.getActivity()).toEqual([]);
    expect(states).toHaveLength(pushed);
  });

  it("does not leave taking files stuck when changed settings start a long listing", async () => {
    const slow = slowFs("slow");
    const { manager, clock } = await setup({ existing: ["slow/Alien.1979.mkv"], fs: slow.fs, listing: true });
    slow.release();
    await tick();
    await h.touch("Inception.2010.mkv");
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);
    slow.hold();
    await saveWatch({ folders: [path.join(h.media, "slow")] });
    expect(await manager.take(true)).toEqual({ kind: "nothing" });
    await tick();
    expect(manager.getState().folders).toMatchObject([{ scanning: true }]);
    slow.release();
    await tick();
    await h.touch("slow/The.Matrix.1999.mkv");
    await clock.run(6_000);
    expect(manager.getState().waiting).toBe(1);
  });

  it("pauses and resumes during the listing", async () => {
    const slow = slowFs("slow");
    const { manager, applied } = await setup({ existing: ["slow/Alien.1979.mkv"], fs: slow.fs, listing: true });
    await manager.setPaused(true);
    // Resumed and paused again before the restart got to the folders.
    const resumed = manager.setPaused(false);
    await manager.setPaused(true);
    await resumed;
    slow.release();
    await applied;
    await tick();
    expect(slow.open.size).toBe(0);
    expect(manager.getState()).toMatchObject({ paused: true, existing: 0 });
    await manager.setPaused(false);
    expect(manager.getState()).toMatchObject({ paused: false, existing: 1 });
    // One watch for the tree, or on Linux one per folder.
    expect(slow.open.has(h.media)).toBe(true);
  });
});

describe("watchNotification", () => {
  it("reports renamed and review counts", () => {
    expect(watchNotification({ renamed: 0, review: 0 })).toBeNull();
    expect(watchNotification({ renamed: 0, review: 1 })).toEqual({ title: "New Files to Review", body: "1 new file from the watch folders is ready for review." });
    expect(watchNotification({ renamed: 3, review: 2 })).toEqual({ title: "New Files Renamed", body: "Renamed 3 new files from the watch folders; 2 wait for review." });
  });
});
