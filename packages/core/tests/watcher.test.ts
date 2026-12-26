import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MEDIA_EXTENSIONS } from "../src/scan";
import type { WatchEvent } from "../src/watchEvents";
import { FINDER_BUSY_BIRTHTIME_MS } from "../src/watchNames";
import { FolderWatcher, normalizeWatchFolders, type FolderWatcherOptions, type ReadyFile } from "../src/watcher";
import { FakeClock, MemoryFs, flush } from "./watchFakes";

const ROOT = path.resolve("/watch/downloads");
const SETTLE = 10_000;
const at = (...parts: string[]) => path.join(ROOT, ...parts);

let clock: FakeClock;
let fs: MemoryFs;
let events: WatchEvent[];
let ready: ReadyFile[];

function create(options: Partial<FolderWatcherOptions> = {}): FolderWatcher {
  return new FolderWatcher({
    folders: [ROOT],
    recursive: true,
    extensions: MEDIA_EXTENSIONS,
    settleMs: SETTLE,
    fs,
    clock,
    onEvent: (e) => events.push(e),
    onReady: (files) => ready.push(...files),
    ...options,
  });
}

const readyPaths = () => ready.map((f) => f.path);
const ofType = <T extends WatchEvent["type"]>(type: T) =>
  events.filter((e): e is Extract<WatchEvent, { type: T }> => e.type === type);

beforeEach(() => {
  clock = new FakeClock();
  fs = new MemoryFs(clock);
  fs.mkdir(ROOT);
  events = [];
  ready = [];
});

describe("files present at start", () => {
  it("leaves them alone and reports how many there were", async () => {
    fs.write(at("Old.Movie.2001.mkv"), 100);
    fs.write(at("sub", "Other.2002.mp4"), 100);
    const watcher = create();
    await watcher.start();
    await clock.advance(60_000);
    expect(ready).toEqual([]);
    expect(ofType("started")[0]!.folders).toEqual([{ folder: ROOT, status: "ok", existing: 2, polling: false }]);
    watcher.stop();
  });

  it("processes them only when asked, after they settle", async () => {
    fs.write(at("Old.Movie.2001.mkv"), 100);
    const watcher = create();
    await watcher.start();
    expect(watcher.processExisting()).toBe(1);
    await clock.advance(SETTLE - 2_000);
    expect(ready).toEqual([]);
    await clock.advance(5_000);
    expect(readyPaths()).toEqual([at("Old.Movie.2001.mkv")]);
    watcher.stop();
  });
});

describe("while the folders are still being listed", () => {
  const OTHER = path.resolve("/watch/share");

  it("counts and processes a folder's existing files only once all are known", async () => {
    fs.write(at("Old.Movie.2001.mkv"), 100);
    fs.write(at("sub", "Other.2002.mp4"), 100);
    fs.hold(at("sub"));
    const watcher = create();
    const started = watcher.start();
    await flush();
    expect(watcher.folderInfo()).toEqual([{ folder: ROOT, status: "ok", existing: 0, polling: false, scanning: true }]);
    expect(watcher.counts().existing).toBe(0);
    expect(watcher.processExisting()).toBe(0);
    fs.release(at("sub"));
    await started;
    expect(watcher.folderInfo()).toEqual([{ folder: ROOT, status: "ok", existing: 2, polling: false }]);
    expect(watcher.processExisting()).toBe(2);
    await clock.advance(SETTLE + 2_000);
    expect(readyPaths()).toHaveLength(2);
    watcher.stop();
  });

  it("works with the folders that are done while another one hangs", async () => {
    fs.write(at("Old.Movie.2001.mkv"), 100);
    fs.write(path.join(OTHER, "Far.2002.mkv"), 100);
    fs.hold(OTHER);
    let listed = 0;
    const watcher = create({ folders: [ROOT, OTHER], onListed: () => (listed += 1) });
    void watcher.start();
    await flush();
    expect(listed).toBe(1);
    expect(watcher.folderInfo().map((f) => [f.existing, f.scanning])).toEqual([[1, undefined], [0, true]]);
    expect(watcher.processExisting()).toBe(1);
    fs.write(at("New.2010.mkv"), 10);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 2);
    expect(readyPaths().sort()).toEqual([at("New.2010.mkv"), at("Old.Movie.2001.mkv")]);
    expect(ofType("started")).toEqual([]);
    watcher.stop();
  });

  it("goes on with the listing when paused and resumed meanwhile, and reports it once", async () => {
    fs.write(at("Old.Movie.2001.mkv"), 100);
    fs.hold(ROOT);
    const watcher = create();
    void watcher.start();
    await flush();
    watcher.stop();
    void watcher.start();
    await flush();
    expect(fs.listed).toHaveLength(1);
    expect(ofType("started")).toEqual([]);
    expect(watcher.folderInfo()[0]).toMatchObject({ scanning: true, existing: 0 });
    fs.release(ROOT);
    await flush();
    expect(ofType("started").map((e) => e.folders[0]!.existing)).toEqual([1]);
    // On Linux the scan that follows a resume adds the watches the pause closed.
    await clock.advance(500);
    expect(fs.watchers.filter((w) => !w.closed)).toHaveLength(1);
    watcher.stop();
    expect(clock.pending).toBe(0);
    expect(fs.watchers.filter((w) => !w.closed)).toHaveLength(0);
  });

  it("lists again from the start when the answer came while paused", async () => {
    fs.write(at("a", "Old.Movie.2001.mkv"), 100);
    fs.write(at("b", "Other.2002.mkv"), 100);
    fs.hold(at("b"));
    const watcher = create();
    void watcher.start();
    await flush();
    watcher.stop();
    fs.release(at("b"));
    await flush();
    expect(watcher.counts().existing).toBe(0);
    expect(watcher.processExisting()).toBe(0);
    await watcher.start();
    expect(watcher.counts().existing).toBe(2);
    watcher.stop();
  });

  it("stops listing at once when stopped", async () => {
    for (let i = 0; i < 20; i++) fs.write(at(`dir${i}`, "Movie.2001.mkv"), 100);
    fs.hold(at("dir0"));
    const watcher = create();
    void watcher.start();
    await flush();
    const calls = fs.listed.length;
    watcher.stop();
    fs.release(at("dir0"));
    await flush();
    expect(fs.listed.length).toBe(calls);
    expect(ofType("started")).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it("leaves files alone that a listing finds late, and picks up those it already passed", async () => {
    fs.mkdir(at("a"));
    fs.mkdir(at("b"));
    fs.hold(at("b"));
    const watcher = create();
    const started = watcher.start();
    await flush();
    fs.write(at("a", "Passed.2010.mkv"), 10);
    fs.write(at("b", "Ahead.2010.mkv"), 10);
    fs.release(at("b"));
    await started;
    expect(watcher.counts().existing).toBe(1);
    await clock.advance(30_000 + SETTLE + 2_000);
    expect(readyPaths()).toEqual([at("a", "Passed.2010.mkv")]);
    watcher.stop();
  });
});

describe("new files", () => {
  it("hands a copied file on once it has not changed for the settle period", async () => {
    const watcher = create();
    await watcher.start();
    fs.write(at("Inception.2010.mkv"), 5_000);
    fs.fire(at("Inception.2010.mkv"));
    await clock.advance(1_000);
    expect(ofType("arriving").map((e) => e.path)).toEqual([at("Inception.2010.mkv")]);
    await clock.advance(SETTLE - 1_000);
    expect(ready).toEqual([]);
    await clock.advance(2_000);
    expect(readyPaths()).toEqual([at("Inception.2010.mkv")]);
    expect(ofType("ready")).toHaveLength(1);
    watcher.stop();
  });

  it("finds new files without any file-system event, by rescanning", async () => {
    const watcher = create({ rescanMs: 30_000 });
    await watcher.start();
    fs.write(at("Inception.2010.mkv"), 5_000);
    await clock.advance(29_000);
    expect(ofType("arriving")).toEqual([]);
    await clock.advance(2_000 + SETTLE + 1_000);
    expect(readyPaths()).toEqual([at("Inception.2010.mkv")]);
    watcher.stop();
  });

  it("waits while a file written slowly keeps growing, however long it takes", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Big.Movie.2020.mkv"), 0);
    fs.fire(file);
    // 2 minutes of writing, a few bytes every 3 seconds (well under the settle period).
    for (let t = 0; t < 120_000; t += 3_000) {
      fs.append(file, 1_000_000);
      await clock.advance(3_000);
      expect(ready).toEqual([]);
    }
    await clock.advance(SETTLE + 1_000);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });

  it("ignores files that are not media", async () => {
    const watcher = create();
    await watcher.start();
    fs.write(at("notes.txt"), 10);
    fs.write(at("Movie.2010.nfo"), 10);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 3);
    expect(ready).toEqual([]);
    expect(events.filter((e) => e.type !== "started")).toEqual([]);
    watcher.stop();
  });

  it("only looks at the top folder without recursion", async () => {
    const watcher = create({ recursive: false });
    await watcher.start();
    fs.write(at("sub", "Deep.2010.mkv"), 10);
    fs.write(at("Top.2010.mkv"), 10);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 2);
    expect(readyPaths()).toEqual([at("Top.2010.mkv")]);
    watcher.stop();
  });

  it("reports a file that disappears before it settles", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Short.Lived.2010.mkv"), 10);
    fs.fire(file);
    await clock.advance(2_000);
    fs.remove(file);
    await clock.advance(SETTLE * 2);
    expect(ready).toEqual([]);
    expect(ofType("gone").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });
});

describe("temporary download names", () => {
  it.each([
    "Movie.2010.mkv.part",
    "Movie.2010.mkv.crdownload",
    "Movie.2010.mkv.!qB",
    "Movie.2010.mkv.download",
    "Movie.2010.mkv.tmp",
    "Movie.2010.mkv.partial",
    ".Movie.2010.mkv.Xa81z2",
    "Movie.2010.mkv.aria2",
  ])("never hands on %s, and picks the file up under its final name", async (temp) => {
    const watcher = create();
    await watcher.start();
    const tempPath = fs.write(at(temp), 1_000);
    fs.fire(tempPath);
    await clock.advance(SETTLE * 5);
    expect(ready).toEqual([]);

    if (!temp.endsWith(".aria2") && !temp.startsWith(".")) {
      expect(ofType("temporary").map((e) => e.finalName)).toEqual(["Movie.2010.mkv"]);
    }
    fs.rename(tempPath, at("Movie.2010.mkv"));
    fs.fire(ROOT);
    await clock.advance(SETTLE + 2_000);
    expect(readyPaths()).toEqual([at("Movie.2010.mkv")]);
    watcher.stop();
  });

  it("waits while a companion (Firefox's .part, aria2's .aria2) sits next to the final name", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Movie.2010.mkv"), 0); // Firefox's empty placeholder
    const part = fs.write(at("Movie.2010.mkv.part"), 1_000);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 4);
    expect(ready).toEqual([]);
    // Done: the .part replaces the placeholder.
    fs.remove(file);
    fs.rename(part, file);
    fs.fire(ROOT);
    await clock.advance(SETTLE + 2_000);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });

  it("does not scan inside a Safari .download bundle or hidden folders", async () => {
    const watcher = create();
    await watcher.start();
    fs.write(at("Movie.2010.mkv.download", "Movie.2010.mkv"), 1_000);
    fs.write(at(".hidden", "Movie.2011.mkv"), 1_000);
    fs.write(at("@eaDir", "Movie.2012.mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 3);
    expect(ready).toEqual([]);
    watcher.stop();
  });

  it("waits while Finder is still copying a file (macOS busy creation date)", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Copying.2010.mkv"), 1_000);
    fs.setBirthtime(file, FINDER_BUSY_BIRTHTIME_MS);
    fs.fire(file);
    await clock.advance(SETTLE * 4);
    expect(ready).toEqual([]);
    fs.setBirthtime(file, clock.now());
    await clock.advance(SETTLE + 2_000);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });
});

describe("no loops", () => {
  it("notices a new file replacing a handled path between scans", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Movie.mkv"), 10);
    await watcher.markHandled([file]);
    fs.write(file, 10); // Same size and timestamp, different inode.
    await watcher.rescanNow();
    await clock.advance(SETTLE);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });

  it("acknowledges only the queued file when a replacement arrives before the batch returns", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Movie.mkv"), 10);
    await watcher.rescanNow();
    await clock.advance(SETTLE);
    fs.write(file, 20);
    await watcher.markHandled([file]);
    await watcher.rescanNow();
    await clock.advance(SETTLE);
    expect(readyPaths()).toEqual([file, file]);
    expect(ready[0]!.identity).not.toEqual(ready[1]!.identity);
    watcher.stop();
  });

  it("refreshes history just before handoff even without another rescan", async () => {
    let recorded = false;
    let known = false;
    const watcher = create({
      beforeScan: async () => { known = recorded; },
      isKnown: () => known,
    });
    await watcher.start();
    const file = fs.write(at("Movie.mkv"), 10);
    await watcher.rescanNow();
    expect(ofType("arriving")).toEqual([{ type: "arriving", path: file }]);
    recorded = true;
    await clock.advance(SETTLE + 1_000);
    expect(ready).toEqual([]);
    expect(watcher.counts()).toMatchObject({ queued: 0, arriving: 0 });
    watcher.stop();
  });

  it("never hands on a file again after it was handled, under any name", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Inception.2010.mkv"), 1_000);
    fs.fire(file);
    await clock.advance(SETTLE + 2_000);
    expect(ready).toHaveLength(1);

    // Renamed in place (same inode), as a move does, then remembered.
    fs.rename(file, at("Inception (2010).mkv"));
    await watcher.markHandled([at("Inception (2010).mkv")]);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 3);
    // Undone (moved back): still the same file.
    fs.rename(at("Inception (2010).mkv"), file);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 3);
    expect(ready).toHaveLength(1);
    expect(ofType("arriving")).toHaveLength(1);
    watcher.stop();
  });

  it("recognizes files known from the history", async () => {
    const watcher = create({ isKnown: () => true });
    await watcher.start();
    fs.write(at("Inception (2010).mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 3);
    expect(ready).toEqual([]);
    expect(ofType("arriving")).toEqual([]);
    watcher.stop();
  });

  it("never scans output folders inside a watched folder", async () => {
    const watcher = create({ excludedFolders: [at("Movies")] });
    await watcher.start();
    fs.write(at("Movies", "Inception (2010)", "Inception (2010).mkv"), 1_000);
    fs.write(at("Incoming.2010.mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 2);
    expect(readyPaths()).toEqual([at("Incoming.2010.mkv")]);
    watcher.stop();
  });
});

describe("real life", () => {
  it("delivers on resume after a pause during the companion check", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Movie.mkv"), 10);
    await watcher.rescanNow();
    const readdir = fs.readdir.bind(fs);
    fs.readdir = async (dir) => {
      const entries = await readdir(dir);
      watcher.stop();
      return entries;
    };
    await clock.advance(SETTLE);
    expect(watcher.isRunning).toBe(false);
    expect(watcher.counts()).toMatchObject({ arriving: 1, queued: 0 });
    expect(ready).toEqual([]);
    fs.readdir = readdir;
    await watcher.start();
    await clock.advance(SETTLE);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });

  it("survives a watched folder that disappears and comes back", async () => {
    const watcher = create({ pollingRescanMs: 5_000 });
    fs.write(at("Before.2001.mkv"), 1_000);
    await watcher.start();
    const settling = fs.write(at("Settling.2002.mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(1_000);

    fs.removeDir(ROOT); // unplugged
    fs.fire(ROOT);
    await clock.advance(2_000);
    expect(ofType("folder_missing").map((e) => e.folder)).toEqual([ROOT]);
    await clock.advance(60_000);
    expect(ofType("folder_missing")).toHaveLength(1); // reported once

    // Plugged back in with the old files and one that arrived meanwhile.
    fs.mkdir(ROOT);
    fs.write(at("Before.2001.mkv"), 1_000);
    fs.write(at("Settling.2002.mkv"), 1_000);
    fs.write(at("Meanwhile.2003.mkv"), 1_000);
    await clock.advance(6_000);
    expect(ofType("folder_restored")).toEqual([{ type: "folder_restored", folder: ROOT, existing: 2 }]);
    // Watched again: a new file after the return is handed on.
    const later = fs.write(at("After.2004.mkv"), 1_000);
    fs.fire(later);
    await clock.advance(SETTLE + 2_000);
    // The file that was still arriving is not lost: it is handed on once settled.
    expect(readyPaths().sort()).toEqual([later, settling].sort());
    expect(ofType("gone")).toEqual([]);
    watcher.stop();
  });

  it("falls back to rescanning when file-system events are not available", async () => {
    fs.watchThrows = "ENOSPC";
    const watcher = create({ pollingRescanMs: 5_000 });
    await watcher.start();
    expect(ofType("polling")).toHaveLength(1);
    fs.write(at("Inception.2010.mkv"), 1_000);
    await clock.advance(5_000 + SETTLE + 2_000);
    expect(readyPaths()).toEqual([at("Inception.2010.mkv")]);
    watcher.stop();
  });

  it("keeps going when a watch stops working", async () => {
    const watcher = create({ pollingRescanMs: 5_000 });
    await watcher.start();
    fs.failWatchers(Object.assign(new Error("watch failed"), { code: "EMFILE" }));
    fs.write(at("Inception.2010.mkv"), 1_000);
    await clock.advance(5_000 + SETTLE + 2_000);
    expect(readyPaths()).toEqual([at("Inception.2010.mkv")]);
    watcher.stop();
  });

  it("reports an unreadable subfolder once and keeps watching the rest", async () => {
    const watcher = create();
    fs.mkdir(at("locked"));
    fs.errors.set(at("locked"), "EACCES");
    await watcher.start();
    fs.write(at("Fine.2010.mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(SETTLE * 2);
    await clock.advance(120_000);
    expect(readyPaths()).toEqual([at("Fine.2010.mkv")]);
    expect(ofType("folder_error").map((e) => [e.folder, e.code])).toEqual([[at("locked"), "EACCES"]]);
    watcher.stop();
  });

  it("reports a watched folder it cannot read, and recovers when it can", async () => {
    fs.errors.set(ROOT, "EACCES");
    const watcher = create({ pollingRescanMs: 5_000 });
    await watcher.start();
    expect(ofType("folder_error").map((e) => e.code)).toEqual(["EACCES"]);
    fs.errors.delete(ROOT);
    await clock.advance(6_000);
    expect(ofType("folder_restored")).toHaveLength(1);
    watcher.stop();
  });

  it("reports an unreadable file once and resumes settling when it becomes readable", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Locked.2010.mkv"), 1_000);
    fs.errors.set(file, "EACCES");
    fs.fire(file);
    await clock.advance(60_000);
    expect(ready).toEqual([]);
    expect(ofType("unreadable").map((e) => e.path)).toEqual([file]);
    fs.errors.delete(file);
    await watcher.rescanNow();
    await clock.advance(SETTLE);
    expect(readyPaths()).toEqual([file]);
    watcher.stop();
  });

  it("hands on thousands of files at once without examining them over and over", async () => {
    const watcher = create();
    await watcher.start();
    for (let i = 0; i < 3_000; i++) fs.write(at(`Movie.Number.${i}.2010.mkv`), 0);
    fs.fire(ROOT);
    await clock.advance(SETTLE + 3_000);
    expect(ready).toHaveLength(3_000);
    expect(new Set(readyPaths()).size).toBe(3_000);
    // One stat to notice, one per check until settled (about settle / check interval), one at hand-over.
    expect(fs.statCalls / 3_000).toBeLessThan(20);
    watcher.stop();
  });

  it("stops cleanly: no timers left behind", async () => {
    const watcher = create();
    await watcher.start();
    fs.write(at("Inception.2010.mkv"), 1_000);
    fs.fire(ROOT);
    await clock.advance(1_000);
    watcher.stop();
    expect(clock.pending).toBe(0);
    expect(fs.watchers.every((w) => w.closed)).toBe(true);
  });
});

describe("events in a folder that is slow to scan", () => {
  const SCAN_MS = 200;
  let scans = 0;

  /** From now on listing a folder takes `ms`, and `scans` counts the scans that start. */
  function slowListings(ms: number): void {
    const readdir = fs.readdir.bind(fs);
    scans = 0;
    fs.readdir = async (dir) => {
      if (dir === ROOT) scans += 1;
      if (ms > 0) await new Promise<void>((resolve) => clock.setTimeout(resolve, ms));
      return readdir(dir);
    };
  }

  /** A watched tree of 10 folders whose scan takes `scanMs`. */
  async function startTree(scanMs: number, options: Partial<FolderWatcherOptions> = {}): Promise<FolderWatcher> {
    for (let i = 0; i < 9; i++) fs.write(at(`Show ${i}`, "Old.mkv"), 10);
    const watcher = create({ settleMs: 600_000, ...options });
    await watcher.start();
    slowListings(scanMs / 10);
    return watcher;
  }

  /** A file changes five times a second for `ms`. Returns how many scans started. */
  async function keepBusy(ms: number): Promise<number> {
    const busy = fs.write(at("Show 0", "Busy.mkv.part"), 1);
    scans = 0;
    for (let t = 0; t < ms; t += 200) {
      fs.append(busy, 1);
      fs.fire(busy);
      await clock.advance(200);
    }
    return scans;
  }

  it("scans a fast folder half a second after an event, as often as events come", async () => {
    const watcher = await startTree(20);
    expect(await keepBusy(60_000)).toBeGreaterThan(80);
    watcher.stop();
  });

  it("spaces scans by what they cost while events keep coming", async () => {
    const watcher = await startTree(SCAN_MS);
    // One every 4.2 seconds (it was about 85).
    const count = await keepBusy(60_000);
    expect(count).toBeGreaterThanOrEqual(13);
    expect(count).toBeLessThanOrEqual(16);
    watcher.stop();
  });

  it("never waits more than five seconds between scans", async () => {
    const watcher = await startTree(3_000);
    // One every 8 seconds: 3 to scan, 5 to wait.
    expect(await keepBusy(80_000)).toBeGreaterThanOrEqual(10);
    watcher.stop();
  });

  it("scans half a second after an event that follows a quiet time", async () => {
    const watcher = await startTree(SCAN_MS);
    await keepBusy(10_000);
    await clock.advance(10_000);
    const file = fs.write(at("Show 1", "New.mkv"), 1);
    fs.fire(file);
    await clock.advance(500 + SCAN_MS);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });

  it("scans half a second after an event that follows the start, and only then spaces scans", async () => {
    const watcher = await startTree(SCAN_MS);
    watcher.stop();
    const resumed = watcher.start();
    await clock.advance(SCAN_MS);
    await resumed;
    const file = fs.write(at("Show 1", "New.mkv"), 1);
    fs.fire(file);
    await clock.advance(500 + SCAN_MS);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    expect(await keepBusy(60_000)).toBeLessThanOrEqual(16);
    watcher.stop();
  });

  it("finds a file whose event was lost at the next event-driven scan", async () => {
    const watcher = await startTree(SCAN_MS);
    await keepBusy(10_000);
    const lost = fs.write(at("Show 1", "Lost.mkv"), 1);
    await keepBusy(5_000);
    expect(ofType("arriving").map((e) => e.path)).toEqual([lost]);
    watcher.stop();
  });

  it("scans again after an event that came during a scan", async () => {
    const watcher = await startTree(SCAN_MS, { rescanMs: 600_000 });
    fs.fire(at("Show 0"));
    await clock.advance(500 + SCAN_MS - 10); // every folder but the last is listed
    const file = fs.write(at("Show 1", "New.mkv"), 1);
    fs.fire(file);
    await clock.advance(500);
    expect(ofType("arriving")).toEqual([]);
    await clock.advance(5_000);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });

  it("does not wait longer when the clock is set back", async () => {
    let offset = 0;
    const shifted = {
      now: () => clock.now() + offset,
      setTimeout: (fn: () => void, ms: number) => clock.setTimeout(fn, ms),
      clearTimeout: (handle: unknown) => clock.clearTimeout(handle),
    };
    const watcher = await startTree(SCAN_MS, { clock: shifted, rescanMs: 600_000 });
    fs.fire(at("Show 0"));
    await clock.advance(1_000);
    offset = -3_600_000;
    const file = fs.write(at("Show 1", "New.mkv"), 1);
    fs.fire(file);
    await clock.advance(5_000);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });

  /**
   * Random changes to a small tree, a third of their events lost. Returns
   * what the watcher knew after each round and which files it handed on.
   */
  async function simulate(seed: number, listingMs: number) {
    clock = new FakeClock();
    fs = new MemoryFs(clock);
    fs.mkdir(ROOT);
    events = [];
    ready = [];
    let state = seed;
    const rnd = (n: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const pick = <T,>(items: readonly T[]) => items[rnd(items.length)]!;
    const FOLDERS = ["A", "B", "Am\u00e9lie", ".hidden", "Movies"];
    const SUFFIXES = [".mkv", ".mkv", ".mkv.part", ".txt"];
    for (let i = 0; i < 12; i++) fs.write(at(pick(FOLDERS), pick(FOLDERS), `${i}.mkv`), 1);
    const watcher = create({ settleMs: 30_000, excludedFolders: [at("Movies")] });
    await watcher.start();
    slowListings(listingMs);
    let id = 100;
    const event = (p: string) => {
      if (rnd(3) > 0) fs.fire(p);
    };
    const rounds: unknown[] = [];
    for (let round = 0; round < 12; round++) {
      for (let k = 0; k < 8; k++) {
        const dir = pick([...fs.dirs].filter((d) => d === ROOT || d.startsWith(ROOT + path.sep)));
        const file = pick([...fs.files.keys()]);
        const op = rnd(6);
        if (op <= 1) {
          event(fs.write(path.join(dir, `${id++}${pick(SUFFIXES)}`), 1));
        } else if (op === 2) {
          event(fs.write(path.join(dir, `${pick(FOLDERS)} ${id++}`, pick(FOLDERS), `${id++}.mkv`), 1));
        } else if (op === 3 && file?.endsWith(".part")) {
          fs.rename(file, file.slice(0, -".part".length));
          event(file);
        } else if (op === 4 && dir !== ROOT) {
          fs.renameDir(dir, at(`Moved ${id++}`));
          event(dir);
        } else if (op === 5 && dir !== ROOT) {
          fs.removeDir(dir);
          event(dir);
        }
        await clock.advance(rnd(1_500));
      }
      fs.fire(ROOT); // one more event, then at most one gap and one scan
      await clock.advance(8_000);
      rounds.push({ existing: watcher.counts().existing, temporary: watcher.counts().temporary });
    }
    await clock.advance(80_000);
    const present = readyPaths().filter((p) => fs.files.has(p));
    const expected = [...fs.files.keys()].filter((p) => {
      const folders = path.relative(ROOT, path.dirname(p)).split(path.sep);
      return p.endsWith(".mkv") && !folders.some((f) => f.startsWith(".")) && folders[0] !== "Movies";
    });
    // Not `queued`: a file handed on and then moved stays queued under its old path.
    const { arriving, temporary, existing } = watcher.counts();
    const counts = { arriving, temporary, existing };
    watcher.stop();
    return { rounds, present: [...new Set(present)].sort(), counts, scans, expected: expected.length };
  }

  it("hands on the same files as with fast scans, whatever happens to the tree and though events are lost", async () => {
    let slowScans = 0;
    let fastScans = 0;
    let handedOn = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const slow = await simulate(seed, 20);
      const fast = await simulate(seed, 0);
      expect([slow.rounds, slow.present, slow.counts], `seed ${seed}`).toEqual([fast.rounds, fast.present, fast.counts]);
      expect(slow.present.length + slow.counts.existing, `seed ${seed}`).toBe(slow.expected);
      slowScans += slow.scans;
      fastScans += fast.scans;
      handedOn += slow.present.length;
    }
    expect(slowScans).toBeLessThan(fastScans * 0.8); // the comparison is not between two equal schedules
    expect(handedOn).toBeGreaterThan(100);
  }, 30_000);
});

describe("normalizeWatchFolders", () => {
  it("drops duplicates and folders inside another watched folder", () => {
    const a = path.resolve("/a");
    const ab = path.resolve("/a/b");
    const c = path.resolve("/c");
    expect(normalizeWatchFolders([ab, a, c, a], true, "linux")).toEqual([a, c]);
    expect(normalizeWatchFolders([ab, a], false, "linux")).toEqual([ab, a]);
  });
});
