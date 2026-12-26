/** A fake clock and an in-memory file system for watch-folder tests (no real timers or events). */

import path from "node:path";
import type { WatchClock, WatchDirEntry, WatchFileSystem, WatchHandle, WatchStat } from "../src/watcher";

/** Let pending promise chains run (in-memory file operations resolve at once). */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

export class FakeClock implements WatchClock {
  private time: number;
  private timers: Timer[] = [];
  private nextId = 1;

  constructor(start = Date.UTC(2026, 10, 21, 17, 0, 0)) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer = { id: this.nextId++, at: this.time + Math.max(0, ms), fn };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Move time forward, running every timer that falls due (and what it schedules). */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    await flush();
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.fn();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

interface MemFile {
  size: number;
  mtimeNs: bigint;
  ino: number;
  birthtimeMs: number;
}

function enoent(p: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, '${p}'`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

function coded(code: string, p: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: operation not permitted, '${p}'`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** An in-memory file system with absolute POSIX-style or native paths. */
export class MemoryFs implements WatchFileSystem {
  readonly files = new Map<string, MemFile>();
  readonly dirs = new Set<string>();
  /** Paths whose readdir/stat fail with this code. */
  readonly errors = new Map<string, string>();
  readonly watchers: Array<{ dir: string; onChange: (renamed?: string) => void; onError: (e: unknown) => void; closed: boolean; inode?: number }> = [];
  /** When set, `watch` throws this code (e.g. ENOSPC for the inotify limit). */
  watchThrows: string | undefined;
  /** Counts of calls, to check that a big folder is not examined over and over. */
  statCalls = 0;
  /** Every folder listed, in order. */
  readonly listed: string[] = [];
  /** Folders whose listing (or files whose stat) waits until `release`. */
  private readonly held = new Map<string, { wait: Promise<void>; release: () => void }>();
  /** Folder listings and watches, in order. */
  readonly calls: string[] = [];
  private nextIno = 100;
  private clock: { now(): number };

  constructor(clock: { now(): number }) {
    this.clock = clock;
  }

  protected norm(p: string): string {
    return path.resolve(p);
  }

  mkdir(dir: string): void {
    let d = this.norm(dir);
    while (!this.dirs.has(d)) {
      this.dirs.add(d);
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  }

  /** Create or replace a file (new inode), or grow/touch it with `append`. */
  write(p: string, size = 0): string {
    const full = this.norm(p);
    this.mkdir(path.dirname(full));
    this.files.set(full, {
      size,
      mtimeNs: BigInt(this.clock.now()) * 1_000_000n,
      ino: this.nextIno++,
      birthtimeMs: this.clock.now(),
    });
    return full;
  }

  /** Append bytes (same inode, new size and modification time). */
  append(p: string, bytes: number): void {
    const f = this.files.get(this.norm(p));
    if (!f) throw enoent(p);
    f.size += bytes;
    f.mtimeNs = BigInt(this.clock.now()) * 1_000_000n + 1n * BigInt(f.size);
  }

  setBirthtime(p: string, ms: number): void {
    this.files.get(this.norm(p))!.birthtimeMs = ms;
  }

  rename(from: string, to: string): void {
    const f = this.files.get(this.norm(from));
    if (!f) throw enoent(from);
    this.files.delete(this.norm(from));
    this.mkdir(path.dirname(this.norm(to)));
    this.files.set(this.norm(to), f);
  }

  remove(p: string): void {
    this.files.delete(this.norm(p));
  }

  /** Remove a folder and everything in it (an unplugged drive). */
  removeDir(dir: string): void {
    const d = this.norm(dir);
    const inside = (p: string) => p === d || p.startsWith(d + path.sep);
    for (const p of [...this.files.keys()]) if (inside(p)) this.files.delete(p);
    for (const p of [...this.dirs]) if (inside(p)) this.dirs.delete(p);
  }

  /** Move or rename a folder with everything in it. */
  renameDir(from: string, to: string): void {
    const a = this.norm(from);
    const b = this.norm(to);
    const inside = (p: string) => p === a || p.startsWith(a + path.sep);
    this.mkdir(path.dirname(b));
    for (const p of [...this.dirs]) {
      if (!inside(p)) continue;
      this.dirs.delete(p);
      this.dirs.add(b + p.slice(a.length));
    }
    for (const [p, f] of [...this.files]) {
      if (!inside(p)) continue;
      this.files.delete(p);
      this.files.set(b + p.slice(a.length), f);
    }
  }

  /** Simulate a file-system event for watchers of `dir` (or a folder above it). */
  fire(p: string): void {
    const full = this.norm(p);
    for (const w of this.watchers) {
      if (!w.closed && (full === w.dir || full.startsWith(w.dir + path.sep))) w.onChange();
    }
  }

  failWatchers(error: unknown): void {
    for (const w of this.watchers) if (!w.closed) w.onError(error);
  }

  /** Make this path answer only after `release` (a slow or hanging network share). */
  hold(p: string): void {
    let release = () => {};
    const wait = new Promise<void>((resolve) => (release = resolve));
    this.held.set(this.norm(p), { wait, release });
  }

  release(p: string): void {
    this.held.get(this.norm(p))?.release();
    this.held.delete(this.norm(p));
  }

  async readdir(dir: string): Promise<WatchDirEntry[]> {
    const d = this.norm(dir);
    this.listed.push(d);
    await this.held.get(d)?.wait;
    this.calls.push(`readdir ${d}`);
    const code = this.errors.get(d);
    if (code) throw coded(code, d);
    if (!this.dirs.has(d)) throw enoent(d);
    const out: WatchDirEntry[] = [];
    for (const sub of this.dirs) if (path.dirname(sub) === d && sub !== d) out.push({ name: path.basename(sub), kind: "directory" });
    for (const file of this.files.keys()) if (path.dirname(file) === d) out.push({ name: path.basename(file), kind: "file" });
    return out;
  }

  async stat(p: string): Promise<WatchStat> {
    this.statCalls += 1;
    const full = this.norm(p);
    if (this.files.has(full)) await this.held.get(full)?.wait;
    const code = this.errors.get(full);
    if (code) throw coded(code, full);
    if (this.dirs.has(full)) return { kind: "directory", dev: "1", ino: "1", size: "0", mtimeNs: "0" };
    const f = this.files.get(full);
    if (!f) throw enoent(full);
    return {
      kind: "file",
      dev: "1",
      ino: String(f.ino),
      size: String(f.size),
      mtimeNs: String(f.mtimeNs),
      birthtimeMs: f.birthtimeMs,
    };
  }

  watch(
    dir: string,
    options: { recursive: boolean },
    onChange: (renamed?: string) => void,
    onError: (e: unknown) => void,
  ): WatchHandle {
    this.calls.push(`watch ${this.norm(dir)} ${options.recursive ? "recursive" : "plain"}`);
    if (this.watchThrows) throw coded(this.watchThrows, dir);
    const w = { dir: this.norm(dir), onChange, onError, closed: false };
    this.watchers.push(w);
    return { close: () => void (w.closed = true) };
  }
}

/**
 * Linux: plain watches only, each following a folder's inode, as inotify
 * does. Every change made through this class reports itself: to the folder's
 * watchers with the entry's name, and to a removed or moved folder's own
 * watchers with its own name.
 */
export class InotifyFs extends MemoryFs {
  /** How many watches the system allows. */
  limit = Infinity;
  /** Events are lost (queue overflow, another computer). */
  silent = false;
  /** Another program has removed folders open: they do not report their own removal. */
  heldOpen = false;
  /** Runs while a folder is being listed: before or after its entries were read. */
  duringReaddir: ((dir: string, when: "before" | "after") => void) | undefined;
  private readonly inodes = new Map<string, number>();
  private nextInode = 1;

  private inode(dir: string): number {
    let id = this.inodes.get(dir);
    if (id === undefined) this.inodes.set(dir, (id = this.nextInode++));
    return id;
  }

  private notify(dir: string, name: string | undefined): void {
    if (this.silent) return;
    const id = this.inodes.get(dir);
    for (const w of [...this.watchers]) if (!w.closed && id !== undefined && w.inode === id) w.onChange(name);
  }

  /** Folders with an open watch that follows what is at that path now, and the number of open watches. */
  open(): { current: string[]; total: number } {
    const open = this.watchers.filter((w) => !w.closed);
    const current = open.filter((w) => this.dirs.has(w.dir) && this.inodes.get(w.dir) === w.inode);
    return { current: current.map((w) => w.dir).sort(), total: open.length };
  }

  override mkdir(dir: string): void {
    const d = this.norm(dir);
    if (this.dirs.has(d)) return;
    const parent = path.dirname(d);
    if (parent !== d) this.mkdir(parent);
    this.dirs.add(d);
    this.inode(d);
    this.notify(parent, path.basename(d));
  }

  override write(p: string, size = 0): string {
    const full = super.write(p, size);
    this.notify(path.dirname(full), path.basename(full));
    return full;
  }

  override append(p: string, bytes: number): void {
    super.append(p, bytes);
    this.notify(path.dirname(this.norm(p)), undefined);
  }

  override removeDir(dir: string): void {
    const d = this.norm(dir);
    const gone = [...this.dirs].filter((x) => x === d || x.startsWith(d + path.sep)).sort((a, b) => b.length - a.length);
    super.removeDir(d);
    for (const x of gone) {
      if (!this.heldOpen) this.notify(x, path.basename(x));
      this.notify(path.dirname(x), path.basename(x));
      this.inodes.delete(x);
    }
  }

  /** Move a folder with everything in it. Folders keep their inodes. */
  moveDir(from: string, to: string): void {
    const a = this.norm(from);
    const b = this.norm(to);
    const inside = (p: string) => p === a || p.startsWith(a + path.sep);
    for (const p of [...this.files.keys()].filter(inside)) {
      this.files.set(b + p.slice(a.length), this.files.get(p)!);
      this.files.delete(p);
    }
    for (const p of [...this.dirs].filter(inside)) {
      const id = this.inode(p);
      this.dirs.delete(p);
      this.inodes.delete(p);
      this.dirs.add(b + p.slice(a.length));
      this.inodes.set(b + p.slice(a.length), id);
    }
    this.notify(b, path.basename(a));
    this.notify(path.dirname(a), path.basename(a));
    this.notify(path.dirname(b), path.basename(b));
  }

  override async stat(p: string): Promise<WatchStat> {
    const s = await super.stat(p);
    return s.kind === "directory" ? { ...s, ino: String(this.inode(this.norm(p))) } : s;
  }

  override async readdir(dir: string): Promise<WatchDirEntry[]> {
    this.duringReaddir?.(this.norm(dir), "before");
    const entries = await super.readdir(dir);
    this.duringReaddir?.(this.norm(dir), "after");
    return entries;
  }

  override watch(
    dir: string,
    options: { recursive: boolean },
    onChange: (renamed?: string) => void,
    onError: (e: unknown) => void,
  ): WatchHandle {
    const d = this.norm(dir);
    const code = this.errors.get(d) ?? (this.open().total >= this.limit ? "ENOSPC" : undefined);
    if (code) throw coded(code, d);
    if (!this.dirs.has(d)) throw enoent(d);
    const handle = super.watch(d, options, onChange, onError);
    this.watchers.at(-1)!.inode = this.inode(d);
    return handle;
  }
}
