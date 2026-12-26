import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MEDIA_EXTENSIONS } from "../src/scan";
import type { WatchEvent } from "../src/watchEvents";
import { FINDER_BUSY_BIRTHTIME_MS } from "../src/watchNames";
import { FolderWatcher, normalizeWatchFolders, type FolderWatcherOptions, type ReadyFile } from "../src/watcher";
import { FakeClock, MemoryFs } from "./watchFakes";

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

describe("targeted scans", () => {
  /** Folders listed since the last call, relative to the root. */
  const listed = () => fs.listed.splice(0).map((d) => path.relative(ROOT, d));

  /** A watched tree of 40 folders with one file each. */
  async function startTree(options: Partial<FolderWatcherOptions> = {}): Promise<FolderWatcher> {
    for (let i = 0; i < 40; i++) fs.write(at(`Show ${i % 8}`, `Season ${i}`, "Old.mkv"), 10);
    const watcher = create({ settleMs: 600_000, ...options });
    await watcher.start();
    listed();
    return watcher;
  }

  it("lists only the folder that keeps changing, and still rescans everything on schedule", async () => {
    const watcher = await startTree({ rescanMs: 30_000 });
    const busy = fs.write(at("Show 0", "Season 0", "Busy.mkv.part"), 1);
    let fullScans = 0;
    let folders = 0;
    // Two minutes with five events a second.
    for (let t = 0; t < 120_000; t += 200) {
      fs.append(busy, 1);
      fs.fire(busy);
      await clock.advance(200);
      const now = listed();
      folders += now.length;
      if (now.includes("")) fullScans += 1;
      else expect(now.filter((d) => d !== path.join("Show 0", "Season 0"))).toEqual([]);
    }
    expect(fullScans).toBeGreaterThanOrEqual(3);
    expect(fullScans).toBeLessThanOrEqual(4);
    // 49 folders in each full scan, one in each of about 240 others (it was 49 in each of 240).
    expect(folders).toBeLessThan(4 * 49 + 250);
    watcher.stop();
  });

  it("finds a file whose event was lost at the next full rescan, however many events arrive", async () => {
    const watcher = await startTree({ rescanMs: 30_000 });
    const lost = fs.write(at("Show 5", "Season 5", "Lost.mkv"), 1);
    const busy = fs.write(at("Show 0", "Season 0", "Busy.mkv.part"), 1);
    for (let t = 0; t < 31_000; t += 200) {
      fs.fire(busy);
      await clock.advance(200);
    }
    expect(ofType("arriving").map((e) => e.path)).toEqual([lost]);
    watcher.stop();
  });

  it("does not postpone the full rescan for a single event shortly before it", async () => {
    const watcher = await startTree({ rescanMs: 30_000 });
    const lost = fs.write(at("Show 5", "Season 5", "Lost.mkv"), 1);
    await clock.advance(25_000);
    fs.fire(at("Show 0", "x.txt"));
    await clock.advance(4_000);
    expect(ofType("arriving")).toEqual([]);
    await clock.advance(1_000);
    expect(ofType("arriving").map((e) => e.path)).toEqual([lost]);
    watcher.stop();
  });

  it.each([
    ["an event without a name", () => fs.fire(at("Show 0"), false)],
    ["an event naming the watched folder itself", () => fs.watchers[0]!.onChange(path.basename(ROOT))],
    ["an event outside the watched folder", () => fs.watchers[0]!.onChange(path.join("..", "elsewhere", "x.mkv"))],
    ["events in too many places", () => { for (let i = 0; i < 1_001; i++) fs.fire(at("Show 0", `${i}.txt`)); }],
    ["a replaced watched folder", () => {
      fs.renameDir(ROOT, path.resolve("/elsewhere"));
      fs.renameDir(path.resolve("/elsewhere", "Show 0"), at("Show 0"));
      fs.renameDir(path.resolve("/elsewhere", "Show 1"), at("Show 1"));
      fs.fire(at("Show 0", "x.txt"));
    }],
  ])("scans everything after %s", async (_what, change) => {
    const watcher = await startTree();
    change();
    await clock.advance(600);
    expect(listed()).toEqual(expect.arrayContaining(["", "Show 0", "Show 1", path.join("Show 1", "Season 1")]));
    watcher.stop();
  });

  it("scans everything after the excluded folders change", async () => {
    const watcher = await startTree({ excludedFolders: [at("Show 1")] });
    watcher.setExcludedFolders([]);
    fs.fire(at("Show 0", "x.txt"));
    await clock.advance(600);
    expect(ofType("arriving").map((e) => e.path)).toHaveLength(5);
    watcher.stop();
  });

  it("looks again inside a folder replaced by another one with the same name and subfolders", async () => {
    const watcher = await startTree();
    fs.renameDir(at("Show 0"), path.resolve("/elsewhere"));
    const file = fs.write(at("Show 0", "Season 0", "New.mkv"), 10);
    fs.fire(at("Show 0")); // moved in: the only event
    await clock.advance(600);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });

  it.each([
    ["darwin", "NFD", (name: string) => name.normalize("NFD")],
    ["win32", "upper case", (name: string) => name.toUpperCase()],
  ] as const)("recognizes a folder an event spells differently (%s, %s)", async (platform, _how, respell) => {
    const watcher = await startTree({ platform });
    const deep = at("Am\u00e9lie", "Extras");
    fs.mkdir(deep);
    await watcher.rescanNow();
    const file = fs.write(path.join(deep, "New.mkv"), 10);
    fs.watchers[0]!.onChange(respell(path.relative(ROOT, file)));
    await clock.advance(600);
    expect(ofType("arriving").map((e) => e.path)).toEqual([file]);
    watcher.stop();
  });

  it("keeps the files of an unreadable subfolder", async () => {
    const watcher = await startTree();
    const file = fs.write(at("Show 0", "Season 0", "deeper", "New.mkv"), 10);
    fs.fire(file);
    await clock.advance(600);
    fs.errors.set(at("Show 0", "Season 0"), "EACCES");
    fs.fire(at("Show 0", "Season 0"));
    await clock.advance(600);
    fs.fire(at("Show 0", "x.txt"));
    await clock.advance(600);
    expect(watcher.counts().arriving).toBe(1);
    expect(ofType("gone")).toEqual([]);
    watcher.stop();
  });

  /**
   * Random changes to a small tree, each reported the way macOS does (a
   * moved folder is one event). With `named` false every scan is a full one.
   */
  async function simulate(seed: number, named: boolean, lossy: boolean) {
    clock = new FakeClock();
    fs = new MemoryFs(clock);
    fs.mkdir(ROOT);
    events = [];
    ready = [];
    const OUTSIDE = path.resolve("/outside");
    fs.mkdir(OUTSIDE);
    let state = seed;
    const rnd = (n: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const pick = <T,>(items: readonly T[]) => items[rnd(items.length)]!;
    const FOLDERS = ["A", "B", "C", "Am\u00e9lie", ".hidden", "Movies", "X.mkv", "watched"];
    const FILES = ["1.mkv", "2.mkv", "1.mkv.part", "X.mkv", "notes.txt", ".3.mkv", "A"];
    const root = path.join(ROOT, "watched"); // its name is also a folder's name
    fs.mkdir(root);
    const watcher: FolderWatcher = create({
      folders: [root],
      settleMs: 3_000,
      platform: "darwin",
      excludedFolders: [path.join(root, "Movies")],
      onReady: (files) => {
        ready.push(...files);
        void watcher.markHandled(files.map((f) => f.path));
      },
    });
    const inside = (dir: string) => [...fs.dirs].filter((d) => d === dir || d.startsWith(dir + path.sep));
    const free = (p: string) => !fs.dirs.has(p) && !fs.files.has(p) && !fs.links.has(p);
    const event = (p: string) => {
      const lost = rnd(3) === 0; // drawn in every mode, so both runs change the same things
      if (!(lossy && lost)) fs.fire(p, named);
    };
    const remove = (p: string) => {
      for (const f of [...fs.files.keys()]) if (f.startsWith(p + path.sep)) event(f);
      for (const d of inside(p).reverse()) event(d);
      fs.removeDir(p);
    };
    for (let i = 0; i < 12; i++) fs.write(path.join(root, pick(FOLDERS), pick(FOLDERS), pick(FILES)), 1);
    await watcher.start();

    const history: string[][] = [];
    for (let step = 0; step < 60; step++) {
      for (let k = rnd(4); k >= 0; k--) {
        const dir = pick(inside(root));
        const file = path.join(dir, pick(FILES));
        const sub = path.join(dir, pick(FOLDERS));
        const op = rnd(9);
        if (op <= 1 && !fs.dirs.has(file) && !fs.links.has(file)) {
          event(fs.write(file, rnd(100)));
        } else if (op === 2 && fs.files.has(file)) {
          fs.remove(file);
          event(file);
        } else if (op === 3 && free(sub)) {
          const made = path.join(sub, pick(FOLDERS));
          event(sub);
          event(made);
          event(fs.write(path.join(made, "1.mkv"), 1));
        } else if (op === 4 && dir !== root) {
          remove(dir);
          if (rnd(2) === 0) event(fs.write(path.join(dir, pick(FOLDERS), "2.mkv"), 1)); // recreated
          event(dir);
        } else if (op === 5 && dir !== root && free(sub)) {
          const to = path.join(root, path.basename(sub));
          if (free(to)) {
            fs.renameDir(dir, to);
            event(dir);
            event(to);
          }
        } else if (op === 6 && dir !== root) {
          // Moved out, and another folder moved in under its name.
          fs.renameDir(dir, path.join(OUTSIDE, String(step), String(k)));
          if (rnd(2) === 0) {
            const other = path.join(OUTSIDE, "new", String(step), String(k));
            fs.write(path.join(other, pick(FOLDERS), pick(FOLDERS), "1.mkv"), 1);
            fs.renameDir(other, dir);
          }
          event(dir);
        } else if (op === 7 && dir !== root) {
          remove(dir);
          if (rnd(2) === 0) fs.links.add(dir);
          else fs.write(dir, 1);
          event(dir);
        } else if (op === 8 && fs.files.has(file) && free(path.join(root, "2.mkv"))) {
          fs.rename(file, path.join(root, "2.mkv"));
          event(file);
          event(path.join(root, "2.mkv"));
        }
      }
      await clock.advance(600);
      history.push(events.map((e) => JSON.stringify(e)).sort());
    }
    const targeted = fs.listed.filter((d) => d === root).length;
    await clock.advance(40_000);
    const present = readyPaths().filter((p) => fs.files.has(p)).sort();
    const counts = watcher.counts();
    watcher.stop();
    return { history, present: [...new Set(present)], counts, rootListed: targeted };
  }

  it("report the same as full scans, at every step, whatever happens to the tree", async () => {
    let targeted = 0;
    let full = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const a = await simulate(seed, true, false);
      const b = await simulate(seed, false, false);
      expect(a.history, `seed ${seed}`).toEqual(b.history);
      expect([a.present, a.counts], `seed ${seed}`).toEqual([b.present, b.counts]);
      targeted += a.rootListed;
      full += b.rootListed;
    }
    expect(targeted).toBeLessThan(full); // the comparison is not between two full scans
  }, 30_000);

  it("with the final full rescan, find the same files when a third of the events is lost", async () => {
    for (let seed = 101; seed <= 115; seed++) {
      const a = await simulate(seed, true, true);
      const b = await simulate(seed, false, true);
      expect([a.present, a.counts], `seed ${seed}`).toEqual([b.present, b.counts]);
    }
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
