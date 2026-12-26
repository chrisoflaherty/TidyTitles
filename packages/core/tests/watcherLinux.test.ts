/** Linux: one plain watch per folder, added by the scan (see the header of `watcher.ts`). */

import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MEDIA_EXTENSIONS } from "../src/scan";
import type { WatchEvent } from "../src/watchEvents";
import { FolderWatcher, type FolderWatcherOptions } from "../src/watcher";
import { FakeClock, flush, InotifyFs, MemoryFs } from "./watchFakes";

const ROOT = path.resolve("/watch/downloads");
const at = (...parts: string[]) => path.join(ROOT, ...parts);
const NEVER = 1e12;

let clock: FakeClock;
let fs: InotifyFs;
let events: WatchEvent[];
let made = 0;

function create(options: Partial<FolderWatcherOptions> = {}): FolderWatcher {
  return new FolderWatcher({
    folders: [ROOT],
    recursive: true,
    extensions: MEDIA_EXTENSIONS,
    settleMs: NEVER,
    // Timed rescans off: a file is found only if a watch reported it.
    rescanMs: NEVER,
    pollingRescanMs: NEVER,
    platform: "linux",
    fs,
    clock,
    onEvent: (e) => events.push(e),
    onReady: () => undefined,
    ...options,
  });
}

const arrived = () => events.filter((e) => e.type === "arriving").map((e) => e.path);
const count = (type: WatchEvent["type"]) => events.filter((e) => e.type === type).length;

/** A new file in `dir` is noticed after the usual delay, and each folder there has one working watch. */
async function expectNoticed(...dir: string[]): Promise<void> {
  await clock.advance(1_000);
  const file = fs.write(at(...dir, `New.${made++}.2020.mkv`), 1);
  await clock.advance(600);
  expect(arrived()).toContain(file);
  expect(fs.open()).toEqual({ current: folders(), total: folders().length });
}

/** The watched folder and everything below it. */
const folders = () => [...fs.dirs].filter((d) => d === ROOT || d.startsWith(ROOT + path.sep)).sort();

beforeEach(() => {
  clock = new FakeClock();
  fs = new InotifyFs(clock);
  fs.mkdir(ROOT);
  events = [];
});

describe("which watches are used", () => {
  const build = async (platform: NodeJS.Platform, recursive: boolean) => {
    const plain = new MemoryFs(clock);
    plain.write(at("Show", "Season 1", "a.mkv"));
    const watcher = create({ platform, recursive, fs: plain });
    await watcher.start();
    await watcher.rescanNow();
    watcher.stop();
    expect(plain.watchers.every((w) => w.closed)).toBe(true);
    return plain.calls;
  };
  const list = [ROOT, at("Show"), at("Show", "Season 1")].map((d) => `readdir ${d}`);

  it("watches the whole tree with one call after listing it on macOS and Windows", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      expect(await build(platform, true)).toEqual([...list, `watch ${ROOT} recursive`, ...list]);
    }
  });

  it("watches each folder just before listing it on Linux", async () => {
    const first = list.flatMap((l) => [`${l.replace("readdir", "watch")} plain`, l]);
    expect(await build("linux", true)).toEqual([...first, ...list]);
  });

  it("watches only the folder itself without subfolders, on every system", async () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(await build(platform, false)).toEqual([list[0], `watch ${ROOT} plain`, list[0]]);
    }
  });
});

describe("folders that come, go, and change", () => {
  it("notices files in a new folder, also those already in it", async () => {
    const watcher = create();
    await watcher.start();
    const file = fs.write(at("Show", "Season 1", "S01E01.mkv"));
    await clock.advance(600);
    expect(arrived()).toEqual([file]);
    await expectNoticed("Show", "Season 1");
    watcher.stop();
  });

  it("notices a file created while its folder is being listed", async () => {
    fs.mkdir(at("a", "b"));
    const late: string[] = [];
    fs.duringReaddir = (dir, when) => {
      if (when === "after" && late.length < 3) late.push(fs.write(path.join(dir, "Late.2020.mkv")));
    };
    const watcher = create();
    await watcher.start();
    await clock.advance(600);
    expect(arrived().sort()).toEqual([...late].sort());
    expect(late).toHaveLength(3);
    watcher.stop();
  });

  it("follows a deep tree that is moved in, renamed, and moved out", async () => {
    const outside = path.resolve("/elsewhere/tree");
    fs.write(path.join(outside, "1", "2", "3", "Deep.2020.mkv"));
    const watcher = create();
    await watcher.start();
    fs.moveDir(outside, at("in"));
    await clock.advance(600);
    expect(arrived()).toEqual([at("in", "1", "2", "3", "Deep.2020.mkv")]);
    await expectNoticed("in", "1", "2", "3");
    fs.moveDir(at("in"), at("renamed"));
    await expectNoticed("renamed", "1", "2", "3");
    fs.moveDir(at("renamed"), outside);
    await clock.advance(600);
    expect(fs.open()).toEqual({ current: [ROOT], total: 1 });
    watcher.stop();
  });

  it("watches the new folder when one is replaced under the same name", async () => {
    fs.mkdir(at("Show", "Season 1"));
    const watcher = create();
    await watcher.start();
    // Deleted and recreated, then swapped for another, faster than a rescan.
    fs.removeDir(at("Show"));
    fs.mkdir(at("Show", "Season 1"));
    await expectNoticed("Show", "Season 1");
    fs.moveDir(at("Show"), at("Old"));
    fs.mkdir(at("Show", "Season 1"));
    await expectNoticed("Show", "Season 1");
    await expectNoticed("Old", "Season 1");
    watcher.stop();
  });

  it("watches the new folder when another program still has the old one open", async () => {
    fs.mkdir(at("Show", "Season 1"));
    fs.heldOpen = true;
    const watcher = create();
    await watcher.start();
    fs.removeDir(at("Show"));
    fs.mkdir(at("Show", "Season 1"));
    await expectNoticed("Show", "Season 1");
    watcher.stop();
  });

  it("watches the new folder when it cannot be listed at first", async () => {
    fs.mkdir(at("Show", "Season 1"));
    const watcher = create();
    await watcher.start();
    fs.moveDir(at("Show"), at("Old"));
    fs.mkdir(at("Show", "Season 1"));
    // The new folder can be watched, but not listed.
    fs.duringReaddir = (dir, when) => {
      if (dir === at("Show") && when === "before") fs.errors.set(dir, "EIO");
      else fs.errors.clear();
    };
    await watcher.rescanNow();
    fs.duringReaddir = undefined;
    fs.errors.clear();
    await watcher.rescanNow();
    await expectNoticed("Show", "Season 1");
    watcher.stop();
  });

  it("watches again when the watched folder itself is replaced", async () => {
    fs.mkdir(at("Show"));
    const watcher = create();
    await watcher.start();
    fs.moveDir(ROOT, path.resolve("/watch/old"));
    fs.mkdir(at("Show"));
    await expectNoticed("Show");
    await expectNoticed();
    watcher.stop();
  });

  it("watches a drive that was mounted over the watched folder, from the next timed rescan on", async () => {
    fs.mkdir(at("Show"));
    const watcher = create({ rescanMs: 30_000 });
    await watcher.start();
    fs.silent = true; // mounting reports nothing
    fs.moveDir(ROOT, path.resolve("/watch/mountpoint"));
    fs.mkdir(at("Show"));
    fs.silent = false;
    await clock.advance(30_000);
    await expectNoticed();
    await expectNoticed("Show");
    watcher.stop();
  });

  it("does not watch folders that are not scanned", async () => {
    fs.mkdir(at("Movies", "Out"));
    fs.mkdir(at(".hidden"));
    fs.mkdir(at("Film.download"));
    const watcher = create({ excludedFolders: [at("Movies", "Out")] });
    await watcher.start();
    expect(fs.open().current).toEqual([ROOT, at("Movies")]);
    watcher.setExcludedFolders([at("Movies")]);
    await watcher.rescanNow();
    expect(fs.open()).toEqual({ current: [ROOT], total: 1 });
    watcher.setExcludedFolders([]);
    await watcher.rescanNow();
    expect(fs.open().current).toEqual([ROOT, at("Movies"), at("Movies", "Out")]);
    watcher.stop();
  });

  it("closes every watch when the folder disappears, and watches again when it is back", async () => {
    fs.mkdir(at("Show"));
    const watcher = create({ pollingRescanMs: 10_000 });
    await watcher.start();
    fs.removeDir(ROOT);
    await clock.advance(600);
    expect(count("folder_missing")).toBe(1);
    expect(fs.open().total).toBe(0);
    fs.mkdir(at("Show"));
    await clock.advance(10_000);
    expect(count("folder_restored")).toBe(1);
    await expectNoticed("Show");
    expect(count("polling")).toBe(0);
    watcher.stop();
  });

  it("ignores a folder removed between being found and being watched", async () => {
    fs.mkdir(at("a"));
    fs.mkdir(at("b"));
    fs.duringReaddir = (dir) => {
      if (dir === ROOT && fs.dirs.has(at("a"))) fs.duringReaddir = () => fs.removeDir(at("a"));
    };
    const watcher = create();
    await watcher.start();
    fs.duringReaddir = undefined;
    expect(count("polling")).toBe(0);
    await expectNoticed("b");
    watcher.stop();
  });

  it("keeps watching around and below an unreadable folder", async () => {
    fs.mkdir(at("Locked"));
    fs.mkdir(at("Show", "Season 1"));
    fs.errors.set(at("Locked"), "EACCES");
    const watcher = create();
    await watcher.start();
    expect(count("polling")).toBe(0);
    expect(count("folder_error")).toBe(1);
    const found = fs.write(at("New.2020.mkv"));
    await clock.advance(600);
    expect(arrived()).toEqual([found]);

    // A folder that cannot be listed for a moment keeps the watches below it.
    fs.errors.set(at("Show"), "EIO");
    await watcher.rescanNow();
    fs.errors.clear();
    const below = fs.write(at("Show", "Season 1", "S01E02.mkv"));
    await clock.advance(600);
    expect(arrived()).toContain(below);
    watcher.stop();
  });
});

describe("pause, limits, and errors", () => {
  it("has every watch back after a pause during a scan", async () => {
    for (const name of ["a", "b", "c"]) fs.mkdir(at(name, "sub"));
    const watcher = create();
    fs.duringReaddir = (dir, when) => {
      if (dir !== at("b") || when !== "after") return;
      fs.duringReaddir = undefined;
      watcher.stop();
      expect(fs.open().total).toBe(0);
      void watcher.start();
      fs.write(at("a", "Paused.2020.mkv"));
    };
    await watcher.start();
    await clock.advance(600);
    expect(arrived()).toEqual([at("a", "Paused.2020.mkv")]);
    await expectNoticed("a", "sub");
    watcher.stop();
    expect(fs.open().total).toBe(0);
  });

  it("leaves no watch open after a pause during a scan", async () => {
    fs.mkdir(at("a", "sub"));
    const watcher = create();
    fs.duringReaddir = (dir) => {
      if (dir === at("a")) watcher.stop();
    };
    await watcher.start();
    await flush();
    expect(fs.open().total).toBe(0);
    expect(clock.pending).toBe(0);
  });

  it("does not collect watches over many cycles", async () => {
    fs.mkdir(at("keep"));
    const watcher = create();
    await watcher.start();
    for (let i = 0; i < 50; i++) {
      fs.write(at("temp", "x", `F${i}.mkv`));
      await clock.advance(600);
      expect(fs.open().total).toBe(4);
      if (i % 2) fs.removeDir(at("temp"));
      else fs.moveDir(at("temp"), path.resolve(`/elsewhere/${i}`));
      await clock.advance(600);
      expect(fs.open().total).toBe(2);
      watcher.stop();
      expect(fs.open().total).toBe(0);
      await watcher.start();
    }
    watcher.stop();
  });

  it("gives every watch back at the system's limit and polls, then tries again ten minutes later", async () => {
    for (let i = 0; i < 20; i++) fs.mkdir(at(`d${i}`));
    fs.limit = 10;
    const watcher = create({ pollingRescanMs: 10_000, rescanMs: 30_000 });
    await watcher.start();
    expect(count("polling")).toBe(1);
    expect(watcher.folderInfo()[0]!.polling).toBe(true);
    expect(fs.open().total).toBe(0);
    const tried = fs.watchers.length;

    const file = fs.write(at("d3", "Polled.2020.mkv"));
    await clock.advance(10_000);
    expect(arrived()).toEqual([file]);
    await clock.advance(9 * 60_000);
    expect(fs.watchers).toHaveLength(tried);

    fs.limit = 1_000;
    await clock.advance(2 * 60_000);
    expect(watcher.folderInfo()[0]!.polling).toBe(false);
    await expectNoticed("d3");
    expect(count("polling")).toBe(1);
    watcher.stop();
  });

  it("tries at every rescan while there is not even one watch to be had", async () => {
    fs.mkdir(at("a"));
    for (const code of ["EMFILE", "ENOSPC"]) {
      events = [];
      fs.errors.clear();
      fs.watchThrows = code;
      const watcher = create({ pollingRescanMs: 10_000 });
      await watcher.start();
      expect(count("polling")).toBe(1);
      expect(fs.open().total).toBe(0);
      fs.watchThrows = undefined;
      await clock.advance(10_000);
      await expectNoticed("a");
      watcher.stop();
    }
  });

  it("starts over when one watch fails later", async () => {
    fs.mkdir(at("a", "b"));
    const watcher = create();
    await watcher.start();
    fs.watchers.find((w) => w.dir === at("a"))!.onError(Object.assign(new Error("EIO"), { code: "EIO" }));
    expect(fs.open().total).toBe(0);
    expect(count("polling")).toBe(1);
    await expectNoticed("a", "b");
    expect(watcher.folderInfo()[0]!.polling).toBe(false);
    watcher.stop();
  });

  it("finds what lost events hid at the next timed rescan", async () => {
    fs.mkdir(at("a"));
    const watcher = create({ rescanMs: 30_000 });
    await watcher.start();
    fs.silent = true;
    const file = fs.write(at("new", "Silent.2020.mkv"));
    await clock.advance(30_000);
    expect(arrived()).toEqual([file]);
    fs.silent = false;
    await expectNoticed("new");
    watcher.stop();
  });

  it("does not list folders over and over for a burst of thousands of files", async () => {
    const watcher = create();
    await watcher.start();
    fs.calls.length = 0;
    for (let i = 0; i < 5_000; i++) fs.write(at(`f${i % 50}`, `M${i}.2020.mkv`));
    await clock.advance(1_200);
    expect(arrived()).toHaveLength(5_000);
    expect(fs.calls.filter((c) => c.startsWith("watch"))).toHaveLength(50);
    expect(fs.calls.filter((c) => c.startsWith("readdir")).length).toBeLessThanOrEqual(102);
    watcher.stop();
  });
});

describe("random changes, also while folders are being listed", () => {
  it.each([1, 2, 3, 4])("misses no file and leaks no watch (seed %i)", async (start) => {
    let seed = start;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >>> 9) % n;
    };
    let k = 0;
    const watcher = create();
    const pick = () => folders()[rnd(folders().length)]!;
    const change = () => {
      const dir = pick();
      // Keep the tree small: from 25 folders on, folders only go away.
      const op = folders().length < 25 ? rnd(12) : 9 + rnd(2);
      if (op < 4) fs.write(path.join(dir, `f${k++}.mkv`));
      else if (op < 7) fs.write(path.join(dir, `n${rnd(3)}`, `m${rnd(3)}`, `f${k++}.mkv`));
      else if (op === 7) {
        watcher.stop();
        void watcher.start();
      } else if (dir !== ROOT || op === 11) {
        // Moved away, or deleted; then often recreated at once under the same name.
        if (op === 8) fs.moveDir(dir, at(`mv${k++}`));
        else if (op === 9) fs.moveDir(dir, path.resolve(`/elsewhere/${k++}`));
        else fs.removeDir(dir);
        if (dir === ROOT || rnd(2)) fs.write(path.join(dir, `n${rnd(3)}`, `f${k++}.mkv`));
      }
    };
    fs.duringReaddir = () => {
      if (rnd(12) === 0) change();
    };
    await watcher.start();
    for (let round = 0; round < 40; round++) {
      for (let i = rnd(4); i >= 0; i--) change();
      await clock.advance([0, 100, 500, 1_500][rnd(4)]!);
      if (round % 10 !== 9) continue;
      const during: typeof fs.duringReaddir = fs.duringReaddir;
      fs.duringReaddir = undefined;
      await clock.advance(2_000);
      expect(fs.open()).toEqual({ current: folders(), total: folders().length });
      const fresh = folders().map((d) => fs.write(path.join(d, `check${k++}.mkv`)));
      await clock.advance(600);
      const found = new Set(arrived());
      expect(fresh.filter((f) => !found.has(f))).toEqual([]);
      const known = [...fs.files.keys()].filter((f) => f.startsWith(ROOT + path.sep)).length;
      expect(watcher.counts().arriving + watcher.counts().existing).toBe(known);
      fs.duringReaddir = during;
    }
    watcher.stop();
    expect(fs.open().total).toBe(0);
  });
});
