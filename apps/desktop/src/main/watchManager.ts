/**
 * Watch folders in the desktop app, while it is open (there is no
 * background service or login item).
 *
 * Core's `FolderWatcher` finds files that finished arriving; they wait in a
 * `WatchQueue` until the window takes them (`take`), which it does only when
 * it would accept a drop: the app is idle and no dialog is open, the same
 * rule as files opened from the Dock (`OpenedPathsQueue`). Then:
 *
 * - Review mode: the files are added to the list and fetched, exactly as if
 *   the user had added them and clicked Fetch (selection questions included).
 * - Automatic mode: they are looked up in batches (`runWatchBatch`, busy
 *   "watching"); unambiguous files are renamed and saved to the history,
 *   and the rest are added to the list and fetched for review.
 *
 * Lookups that fail (service down) wait with a growing delay. Everything the
 * watcher does is kept in an activity log (in memory, until the app quits).
 *
 * No Electron imports: `app.ts` supplies the state channel and notification.
 */

import { stat } from "node:fs/promises";
import path from "node:path";
import {
  FolderWatcher,
  HistoryIdentities,
  WATCH_REVIEW_TEXT,
  WatchQueue,
  createWatchScanLimiter,
  extensionsForMediaType,
  handledPaths,
  type PlannedOperation,
  type ReadyFile,
  type Settings,
  type WatchClock,
  type WatchEvent,
  type WatchFileSystem,
  type WatchFileOutcome,
  type WatchSettings,
} from "@tidytitles/core";
import type { WatchActivityEntry, WatchTakeOutcome, WatchViewState } from "../shared/ipc";
import type { AppController } from "./controller";
import { plural } from "./counts";

type ReviewFile = Extract<WatchFileOutcome, { result: "review" }>;

/** Files per automatic batch. */
export const WATCH_BATCH_SIZE = 100;
/** At most this many files are added to the list at once (the limit of a drop). */
export const MAX_WATCH_ADD = 10_000;
/** How long the window and Save wait for the folders to be listed. */
export const LISTING_WAIT_MS = 250;
/** Activity entries kept. */
export const MAX_ACTIVITY = 2_000;

export interface WatchManagerOptions {
  controller: AppController;
  /** Push the state to the window. */
  emit: (state: WatchViewState) => void;
  /** Files were renamed or added for review (the window decides whether to notify). */
  finished: (summary: { renamed: number; review: number }) => void;
  fs?: WatchFileSystem;
  clock?: WatchClock;
  /** Watcher timings (tests). */
  timings?: { rescanMs?: number; pollingRescanMs?: number; checkMs?: number; initialBackoffMs?: number };
  platform?: NodeJS.Platform;
}

/** What makes a running watcher obsolete when it changes. */
function watcherKey(watch: WatchSettings): string {
  return JSON.stringify([watch.enabled, watch.folders, watch.recursive, watch.settleSeconds]);
}

function outputFolders(settings: Settings): string[] {
  return [settings.output.movie, settings.output.tv, settings.output.music].filter((f) => f.trim() !== "");
}

export class WatchManager {
  private readonly controller: AppController;
  private readonly options: WatchManagerOptions;
  private readonly queue: WatchQueue;
  private readonly history: HistoryIdentities;
  // Node normally has four filesystem workers. Keep one free for loading the
  // window and saving settings even if several shares stop answering.
  private readonly scanLimiter = createWatchScanLimiter(3);
  private watcher: FolderWatcher | null = null;
  private key = "";
  private paused = false;
  private taking = false;
  private disposed = false;
  private readonly activity: WatchActivityEntry[] = [];
  private nextActivityId = 1;
  private readonly totals = { renamed: 0, review: 0, skipped: 0 };
  private emitTimer: NodeJS.Timeout | null = null;

  constructor(options: WatchManagerOptions) {
    this.options = options;
    this.controller = options.controller;
    this.history = new HistoryIdentities(options.controller.configService);
    this.queue = new WatchQueue({
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.timings?.initialBackoffMs !== undefined ? { initialBackoffMs: options.timings.initialBackoffMs } : {}),
      onAvailable: () => this.changed(),
    });
  }

  private get settings(): Settings {
    return this.controller.currentSettings;
  }

  /**
   * `apply`, waiting for the folders to be listed only up to `ms`: a slow or
   * dead share must not hold back the window or Save. The listing goes on.
   */
  async applyWithin(ms = LISTING_WAIT_MS): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
    await Promise.race([this.apply(), timeout]).finally(() => clearTimeout(timer));
  }

  /** Start, restart, or stop watching to match the settings. Resolves once the folders are listed. */
  async apply(): Promise<void> {
    if (this.disposed) return;
    const watch = this.settings.watch;
    this.watcher?.setExcludedFolders(outputFolders(this.settings));
    const key = watcherKey(watch);
    if (key === this.key) {
      this.changed();
      return;
    }
    this.key = key;
    this.stopWatcher();
    this.queue.clear();
    if (watch.enabled && watch.folders.length > 0) {
      const invalid = watch.folders.find((folder) => !path.isAbsolute(folder));
      if (invalid !== undefined) {
        this.log({ kind: "folder", path: invalid, text: "Watching disabled. Watch folders must use absolute paths." });
        this.changed();
        return;
      }
      this.watcher = new FolderWatcher({
        folders: watch.folders,
        scanLimiter: this.scanLimiter,
        recursive: watch.recursive,
        extensions: extensionsForMediaType(undefined),
        settleMs: watch.settleSeconds * 1_000,
        excludedFolders: outputFolders(this.settings),
        isKnown: (identity) => this.history.has(identity),
        beforeScan: () => this.history.refresh(),
        ...(this.options.fs ? { fs: this.options.fs } : {}),
        ...(this.options.clock ? { clock: this.options.clock } : {}),
        ...(this.options.platform ? { platform: this.options.platform } : {}),
        ...this.options.timings,
        onEvent: (event) => this.onEvent(event),
        onReady: (files) => this.queue.add(files),
        onListed: () => this.changed(),
      });
      if (!this.paused) await this.startWatcher();
    }
    this.changed();
  }

  private async startWatcher(): Promise<void> {
    const watcher = this.watcher;
    if (!watcher) return;
    await this.history.refresh().catch(() => undefined);
    if (watcher !== this.watcher || this.paused) return;
    const listed = watcher.start();
    this.changed(); // Shown as being listed until then.
    await listed;
  }

  private stopWatcher(): void {
    this.watcher?.stop();
    this.watcher = null;
  }

  /** Pause or resume. Files that arrived while paused are picked up on resume. */
  async setPaused(paused: boolean): Promise<void> {
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.watcher?.stop();
      this.log({ kind: "info", path: "", text: "Watching paused" });
    } else {
      this.log({ kind: "info", path: "", text: "Watching resumed" });
      await this.startWatcher();
    }
    this.changed();
  }

  /** Treat the files already in the folders as new arrivals. */
  processExisting(): number {
    const n = this.watcher?.processExisting() ?? 0;
    if (n > 0) this.log({ kind: "info", path: "", text: `Processing ${plural(n, "file")} that ${n === 1 ? "was" : "were"} already in the watch folders` });
    this.changed();
    return n;
  }

  retryNow(): void {
    this.queue.retryNow();
    this.changed();
  }

  getActivity(): WatchActivityEntry[] {
    return [...this.activity].reverse();
  }

  getState(): WatchViewState {
    const watch = this.settings.watch;
    const counts = this.watcher?.counts() ?? { arriving: 0, temporary: 0, existing: 0, queued: 0 };
    return {
      enabled: this.watcher !== null,
      paused: this.paused,
      mode: watch.mode,
      folders: this.watcher?.folderInfo() ?? [],
      arriving: counts.arriving,
      temporary: counts.temporary,
      waiting: this.queue.size,
      retrying: this.queue.retrying,
      retryAt: this.queue.retryAt ?? null,
      existing: counts.existing,
      totals: { ...this.totals },
      activityCount: this.nextActivityId - 1,
      latest: this.activity.at(-1) ?? null,
    };
  }

  /**
   * Files the user renamed from the list: never pick them up again (a copy
   * or a link in a watched folder is a new file otherwise).
   */
  async noteRenamed(operations: readonly PlannedOperation[] | null): Promise<void> {
    if (!this.watcher || !operations) return;
    const paths: string[] = [];
    for (const op of operations) {
      if (op.status !== "completed") continue;
      paths.push(op.source, op.destination, ...op.associatedFiles.map((a) => a.destination));
    }
    await this.watcher.markHandled(paths);
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatcher();
    this.queue.clear();
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
  }

  // -------------------------------------------------------------------------
  // Taking arrivals
  // -------------------------------------------------------------------------

  /**
   * Called by the window when it would accept a drop. Waiting files go into
   * the list (review) or through automatic batches.
   */
  async take(accept: boolean): Promise<WatchTakeOutcome> {
    if (this.queue.size === 0) return { kind: "nothing" };
    if (!accept || this.taking || this.controller.isBusy || this.paused) return { kind: "busy" };
    this.taking = true;
    try {
      if (watcherKey(this.settings.watch) !== this.key) {
        void this.apply(); // A listing that hangs must not block later arrivals.
        return { kind: "nothing" };
      }
      return this.settings.watch.mode === "automatic" ? await this.takeAutomatic() : await this.takeForReview(this.queue.take(MAX_WATCH_ADD));
    } finally {
      this.taking = false;
      this.changed();
    }
  }

  /** Add files to the list and fetch, as if the user had dropped them and clicked Fetch. */
  private async takeForReview(files: readonly (ReadyFile | ReviewFile)[], renamed = 0): Promise<WatchTakeOutcome> {
    const candidates: (ReadyFile | ReviewFile)[] = [];
    for (const file of files) {
      if ((await stat(file.path).catch(() => undefined))?.isFile()) candidates.push(file);
      else this.watcher?.forget(file.path);
    }
    const paths = candidates.map((file) => file.path);
    let review = 0;
    if (paths.length > 0) {
      const added = new Set<string>();
      await this.controller.addPaths(paths, { onAdded: (file) => added.add(file) });
      review = added.size;
      for (const file of candidates) {
        const p = file.path;
        if (!added.has(p)) {
          this.totals.skipped += 1;
          this.log({ kind: "skipped", path: p, text: "Not added for review. Check the media type filter and files already listed." });
        } else if ("reason" in file) {
          const { operation, reason, message } = file;
          this.log({
            kind: "review",
            path: p,
            reason,
            ...(operation?.status === "pending" && operation.destination !== p ? { destination: operation.destination } : {}),
            text: `Waiting for review: ${WATCH_REVIEW_TEXT[reason]}${reason === "rename_failed" && message ? ` (${message})` : ""}`,
          });
        } else {
          this.log({ kind: "review", path: p, reason: "review_mode", text: "Added to the list for review" });
        }
      }
      // A skipped arrival must not be re-delivered on every rescan.
      await this.watcher?.markHandled(paths);
      this.totals.review += review;
      if (review > 0) await this.controller.fetch();
    }
    if (renamed > 0 || review > 0) this.options.finished({ renamed, review });
    return { kind: "done", renamed, review };
  }

  private async takeAutomatic(): Promise<WatchTakeOutcome> {
    let renamed = 0;
    const forReview: (ReadyFile | ReviewFile)[] = [];
    while (this.queue.size > 0 && !this.disposed && !this.paused) {
      const batch = this.queue.take(WATCH_BATCH_SIZE);
      const result = await this.controller.runWatchBatch(batch);
      if (!result) {
        this.queue.putBack(batch);
        void this.apply();
        if (!this.paused && this.settings.watch.mode === "review") {
          forReview.push(...this.queue.take(MAX_WATCH_ADD));
        }
        break;
      }
      const byPath = new Map(batch.map((f) => [f.path, f]));
      await this.watcher?.markHandled(handledPaths(result.outcomes.filter((o) => o.result !== "review")));
      const retry: ReadyFile[] = [];
      let retryMessage = "";
      for (const o of result.outcomes) {
        switch (o.result) {
          case "renamed":
            renamed += 1;
            this.totals.renamed += 1;
            this.log({
              kind: "renamed",
              path: o.path,
              destination: o.operation.destination,
              text: [
                `Renamed to ${path.basename(o.operation.destination)}`,
                o.operation.errorMessage,
                result.historyError !== undefined ? `Could not save undo history: ${result.historyError}` : undefined,
              ].filter(Boolean).join(". "),
            });
            break;
          case "review":
            forReview.push(o);
            break;
          case "unchanged":
            this.log({ kind: "skipped", path: o.path, text: "Already has its new name" });
            break;
          case "changed":
            this.watcher?.resettle(o.path);
            break;
          case "gone":
            this.watcher?.forget(o.path);
            this.totals.skipped += 1;
            this.log({ kind: "skipped", path: o.path, text: "Gone before it could be renamed" });
            break;
          case "retry":
            retry.push(byPath.get(o.path)!);
            retryMessage ||= o.message;
            break;
        }
      }
      if (retry.length > 0) {
        const at = this.queue.retryLater(retry);
        for (const f of retry) {
          this.log({ kind: "retry", path: f.path, text: `Lookup failed (${retryMessage}); trying again at ${timeText(at)}` });
        }
      } else {
        this.queue.succeeded();
      }
      this.changed();
    }
    // Files that need the user: into the list, fetched for review.
    return this.takeForReview(forReview, renamed);
  }

  // -------------------------------------------------------------------------
  // Events and state
  // -------------------------------------------------------------------------

  private onEvent(event: WatchEvent): void {
    switch (event.type) {
      case "started":
        this.log({
          kind: "info",
          path: "",
          text: `Watching ${plural(event.folders.length, "folder")}${event.folders.some((f) => f.existing > 0) ? `; ${plural(event.folders.reduce((n, f) => n + f.existing, 0), "file")} already there left alone` : ""}`,
        });
        break;
      case "folder_missing":
        this.log({ kind: "folder", path: event.folder, text: "Folder missing; checking again regularly" });
        break;
      case "folder_restored":
        this.log({
          kind: "folder",
          path: event.folder,
          text: `Folder back${event.existing > 0 ? `; ${plural(event.existing, "file")} there left alone` : ""}`,
        });
        break;
      case "folder_error":
        this.log({ kind: "folder", path: event.folder, text: `Can’t read this folder: ${event.message}` });
        break;
      case "polling":
        this.log({ kind: "folder", path: event.folder, text: "No change notifications here; rescanning it regularly instead" });
        break;
      case "gone":
        this.totals.skipped += 1;
        this.log({ kind: "skipped", path: event.path, text: "Gone before it finished arriving" });
        break;
      case "unreadable":
        this.totals.skipped += 1;
        this.log({ kind: "skipped", path: event.path, text: `Can’t read this file: ${event.message}` });
        break;
      default:
        break;
    }
    this.changed();
  }

  private log(entry: Omit<WatchActivityEntry, "id" | "time">): void {
    const now = this.options.clock?.now() ?? Date.now();
    this.activity.push({ ...entry, id: this.nextActivityId++, time: now });
    if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
  }

  /** Push the state, at most every 200 ms (thousands of files can arrive at once). */
  private changed(): void {
    if (this.disposed || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      if (!this.disposed) this.options.emit(this.getState());
    }, 200);
  }
}

const TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

function timeText(epochMs: number): string {
  return TIME.format(new Date(epochMs));
}
