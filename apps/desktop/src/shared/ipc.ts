/**
 * The IPC contract between the main process and the renderer.
 *
 * Main and preload import the channel names (`IPC`, `EVENTS`) as values; the
 * renderer imports only types from this module. Every payload is plain JSON.
 *
 * Main owns the authoritative state (files, the planned operations, the
 * running fetch). The renderer receives `AppState` snapshots and refers to
 * files by id; it never sends paths back for renaming.
 */

import type {
  ApiKeyStatus,
  HistoryEntrySummary,
  TransferMode,
  UndoKeptReason,
  EditableName,
  FileNameProblem,
  LookupErrorInfo,
  MatchQuery,
  MatchQueryType,
  MediaTypeChoice,
  NamingPreset,
  TemplateFieldDoc,
  OperationSummary,
  PlannedOperation,
  ProviderChoice,
  SelectableOption,
  Settings,
  UndoItemStatus,
  CreatedFileUndoOutcome,
  NfoWriteResult,
  TagUndoOutcome,
  TagWriteResult,
  WatchFolderInfo,
  WatchMode,
  WatchReviewReason,
} from "@tidytitles/core";

/** Request/response channels (renderer -> main, `ipcRenderer.invoke`). */
export const IPC = {
  getState: "state:get",
  addFilesDialog: "files:add-dialog",
  addPaths: "files:add-paths",
  takeOpenedPaths: "files:take-opened",
  removeFiles: "files:remove",
  clearFiles: "files:clear",
  setOptions: "options:set",
  fetch: "fetch:start",
  cancelFetch: "fetch:cancel",
  answerSelection: "selection:answer",
  skipRemainingSelections: "selection:skip-remaining",
  rename: "rename:start",
  undo: "undo:start",
  getSettings: "settings:get",
  previewTemplates: "settings:preview-templates",
  saveSettings: "settings:save",
  openExternal: "shell:open-external",
  getUpdateState: "updates:get",
  checkForUpdates: "updates:check",
  restartToUpdate: "updates:restart",
  openReleasePage: "updates:open-release-page",
  setAutoCheckForUpdates: "updates:set-auto-check",
  chooseFolder: "dialog:choose-folder",
  getHistory: "history:get",
  undoEntry: "history:undo-entry",
  getMatchContext: "match:context",
  searchMatches: "match:search",
  chooseMatch: "match:choose",
  cancelMatch: "match:cancel",
  clearMatch: "match:clear",
  getEditableName: "name:get",
  setFileName: "name:set",
  getWatchState: "watch:get",
  takeWatchArrivals: "watch:take",
  setWatchPaused: "watch:set-paused",
  processExistingWatchFiles: "watch:process-existing",
  retryWatchNow: "watch:retry-now",
  getWatchActivity: "watch:activity",
  chooseWatchFolder: "dialog:choose-watch-folder",
} as const;

/** Event channels (main -> renderer, `webContents.send`). */
export const EVENTS = {
  state: "event:state",
  progress: "event:progress",
  earlyNames: "event:early-names",
  selectionRequest: "event:selection-request",
  selectionClosed: "event:selection-closed",
  menuCommand: "event:menu-command",
  updateState: "event:update-state",
  pathsOpened: "event:paths-opened",
  watchState: "event:watch-state",
} as const;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** `process.platform` of the main process. */
export type Platform = "darwin" | "win32" | "linux" | (string & {});

export type FileKind = "video" | "audio";

/** A file in the list. */
export interface FileEntry {
  /** Stable id for this entry while it is in the list. */
  id: number;
  path: string;
  name: string;
  directory: string;
  kind: FileKind;
}

/** What main is doing right now (null: idle). */
export type BusyKind = "adding" | "fetching" | "renaming" | "undoing" | "saving" | "correcting" | "watching" | "checking";

/** Toolbar options for the next fetch / rename. */
export interface RunOptions {
  mediaType: MediaTypeChoice;
  provider: ProviderChoice;
  /** Scan subfolders when adding folders. */
  recursive: boolean;
  /** Download cover art after renaming. Defaults to `[cover_art] enabled`. */
  coverArt: boolean;
  /** Move, copy, or hard link. Defaults to `[output] transfer_mode`. */
  transferMode: TransferMode;
}

/** The `[output]` folders ("" keeps files next to the originals). */
export interface OutputFolders {
  movie: string;
  tv: string;
  music: string;
}

/**
 * - "none": no fetch has run for the current list
 * - "planned": `operations` holds a plan that can be renamed
 * - "incomplete": files were added to the plan, and only the others have
 *   operations; it can be renamed after the next fetch, which looks them up
 * - "renamed": `operations` holds the results of a rename
 */
export type PlanState = "none" | "planned" | "incomplete" | "renamed";

export type StatusTone = "info" | "success" | "warning" | "error";

export interface StatusMessage {
  text: string;
  tone: StatusTone;
}

/** The most recent history entry (what Undo will revert). */
export interface LastRenameInfo {
  /** Local time, "YYYY-MM-DDTHH:MM:SS[.ffffff]" (no offset). */
  timestamp: string;
  transfer: HistoryEntrySummary["transfer"];
  /** Number of main files in the entry. */
  operations: number;
  /** Main plus associated files. */
  files: number;
}

/** Cover art of the latest rename that asked for it. It downloads after the rename is done. */
export interface CoverArtState {
  downloading: boolean;
  /** Renamed files that have cover art (known when the download is over). */
  downloaded: number;
}

/** Snapshot of the main-process state, pushed on every change. */
export interface AppState {
  files: FileEntry[];
  /**
   * One operation per file, index-aligned with `files`, when `plan` is not
   * "none". While it is "incomplete", files without one are left out.
   */
  operations: PlannedOperation[] | null;
  plan: PlanState;
  busy: BusyKind | null;
  /** Counts the fetches, so early names are only shown for the one running. */
  fetchId: number;
  options: RunOptions;
  providerChoices: ProviderChoice[];
  apiKeys: ApiKeyStatus;
  lastRename: LastRenameInfo | null;
  status: StatusMessage;
  /** Null until a rename asks for cover art. */
  coverArt: CoverArtState | null;
  /** Set when config.toml could not be loaded. */
  configError: string | null;
  configFile: string;
  platform: Platform;
  /** Where renamed files go, per media kind. */
  output: OutputFolders;
  /** `[write_metadata]`: what a rename also writes (for the rename confirmation). */
  writeMetadata: Settings["writeMetadata"];
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type ProgressPhase = "parse" | "fetch" | "rename" | "undo";

export interface ProgressEvent {
  phase: ProgressPhase;
  current: number;
  total: number;
  message: string;
}

export type SelectionKind = "movie" | "show" | "track";

/** Main asks the renderer to choose among several matches. */
export interface SelectionRequest {
  /** Correlation id; answer with `answerSelection(id, ...)`. */
  id: string;
  filename: string;
  kind: SelectionKind;
  options: SelectableOption[];
}

/**
 * The name one file would get, shown while other files are still looked up.
 * Not part of the plan: nothing can be renamed or corrected from it, and
 * the plan can still decide otherwise (duplicates, conflicts).
 */
export interface EarlyName {
  /** The file's id. */
  id: number;
  destination: string;
  /** Which output folder applies. */
  kind: keyof OutputFolders;
}

export interface EarlyNamesEvent {
  /** `AppState.fetchId` of the fetch that found them. */
  fetchId: number;
  names: EarlyName[];
}

export type MenuCommand =
  | "addFiles"
  | "addFolder"
  | "clear"
  | "fetch"
  | "cancelFetch"
  | "rename"
  | "undo"
  | "settings"
  | "checkForUpdates"
  | "history";

export interface EventPayloads {
  [EVENTS.state]: AppState;
  [EVENTS.progress]: ProgressEvent | null;
  /** Names found so far by the running fetch (display only; see `EarlyName`). */
  [EVENTS.earlyNames]: EarlyNamesEvent;
  [EVENTS.selectionRequest]: SelectionRequest;
  /** The request was withdrawn (the fetch ended or was canceled). */
  [EVENTS.selectionClosed]: { id: string };
  [EVENTS.menuCommand]: MenuCommand;
  [EVENTS.updateState]: UpdateState;
  /**
   * Files or folders were opened with the app (Dock, Finder's Open With, the
   * command line) and wait in main; take them with `takeOpenedPaths`.
   */
  [EVENTS.pathsOpened]: null;
  /** The watch folders' state changed (see `WatchViewState`). */
  [EVENTS.watchState]: WatchViewState;
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

/** Why this copy cannot install updates itself (it offers a download link instead). */
export type ManualUpdateReason =
  /** macOS: not signed with a Developer ID (ad-hoc), so the system updater rejects it. */
  | "unsigned"
  /** macOS: running from the disk image, a translocated copy, or a read-only folder. */
  | "location"
  /** Linux: not running from the AppImage. */
  | "notAppImage"
  /** No update configuration in the package (not installed by the installer). */
  | "noUpdateConfig"
  /** The update was downloaded but could not be installed. */
  | "installFailed"
  /** The update could not be downloaded. */
  | "downloadFailed";

/** Why updates are turned off entirely. */
export type UpdatesOffReason = "development" | "test" | "disabled";

/** How this copy of the app gets new versions. */
export type UpdateCapability =
  | { kind: "self" }
  | { kind: "manual"; reason: ManualUpdateReason }
  | { kind: "off"; reason: UpdatesOffReason };

export type UpdateErrorKind = "offline" | "timeout" | "notFound" | "unknown";

/** The updater state machine. */
export type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  /** `percent` is null until the first progress report. */
  | { kind: "downloading"; version: string; percent: number | null }
  /** Downloaded; installs on restart or quit. */
  | { kind: "ready"; version: string }
  | { kind: "upToDate" }
  | { kind: "error"; error: UpdateErrorKind }
  /** A newer version exists but this copy cannot install it (see `capability`). */
  | { kind: "unsupported"; version: string; reason: ManualUpdateReason };

export interface UpdateState {
  status: UpdateStatus;
  capability: UpdateCapability;
  currentVersion: string;
  /** "Check for updates automatically" (stored in userData, not config.toml). */
  autoCheck: boolean;
  /** Whether the user asked for the current or most recent check. */
  manual: boolean;
  /** Increases with every check, so the renderer can tell one result from the next. */
  checkId: number;
}

export type RestartToUpdateResult = "restarting" | "busy" | "notReady";

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface AddResult {
  added: number;
  total: number;
}

export type FetchOutcome =
  | { kind: "done"; summary: OperationSummary }
  | { kind: "canceled" }
  | { kind: "error"; message: string }
  | { kind: "busy" }
  | { kind: "empty" };

export interface RenameFailure {
  name: string;
  message: string;
}

export type RenameOutcome =
  | {
      kind: "done";
      summary: OperationSummary;
      /** Associated files moved along with completed operations. */
      associatedRenamed: number;
      /** Whether cover art is downloaded; `AppState.coverArt` follows it. */
      coverArtAttempted: boolean;
      /** How the files got their new names. */
      transferMode: TransferMode;
      failures: RenameFailure[];
      historySaved: number;
      /** Disk changes succeeded but couldn't be recorded for undo. */
      historyError?: string;
      /** Main files that succeeded while some associated files failed. */
      associatedFailures?: RenameFailure[];
      /** Tags and NFO files written (`[write_metadata]`); absent when both are off. */
      metadata?: RenameMetadataReport;
    }
  | { kind: "error"; message: string }
  | { kind: "busy" }
  | { kind: "nothing" };

/** What one renamed file got besides its new name. */
export interface MetadataFileReport {
  /** The file's new name. */
  name: string;
  tags?: TagWriteResult;
  nfo?: NfoWriteResult[];
}

/** Tags and NFO files a rename wrote, per file (only files with something to report). */
export interface RenameMetadataReport {
  musicTags: boolean;
  nfo: boolean;
  files: MetadataFileReport[];
}

export interface UndoItemView {
  name: string;
  status: UndoItemStatus;
  errors: string[];
  /** Files left in place on purpose (file name and why). */
  kept: { name: string; reason: UndoKeptReason }[];
  /** Tags the rename wrote: put back, or why not. */
  tags?: TagUndoOutcome;
  /** NFO files the rename created (file name, what undo did). */
  createdFiles?: (Omit<CreatedFileUndoOutcome, "path"> & { name: string })[];
}

export type UndoOutcome =
  | {
      kind: "done";
      historyFound: boolean;
      undone: number;
      missing: number;
      /** Operations with files left in place on purpose. */
      kept: number;
      failed: number;
      items: UndoItemView[];
    }
  | { kind: "error"; message: string }
  | { kind: "busy" };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface TemplateSet {
  movie: string;
  tv: string;
  music: string;
}

export interface TemplatePreviewItem {
  /** Rendered sample filename; undefined when the template has errors. */
  preview?: string;
  errors: string[];
}

export type TemplatePreview = Record<keyof TemplateSet, TemplatePreviewItem>;

/** What the settings dialog edits. A subset of core `Settings`. */
export interface EditableSettings {
  templates: TemplateSet;
  api: Settings["api"];
  associatedFiles: Settings["associatedFiles"];
  coverArt: Settings["coverArt"];
  conflictResolution: string;
  tvProvider: string;
  output: Settings["output"];
  history: Settings["history"];
  /** `[tv]`: the episode order. */
  tv: Settings["tv"];
  /** `[metadata]`: the metadata language code, and whether an exact movie match is taken without asking. */
  metadata: Settings["metadata"];
  /** `[write_metadata]`: tags into music files, NFO files. */
  writeMetadata: Settings["writeMetadata"];
  /** `[watch]`: watch folders. */
  watch: Settings["watch"];
}

/** A metadata language the settings offer: its code (stored) and English name. */
export interface MetadataLanguageChoice {
  code: string;
  name: string;
}

/** For each TV provider and episode order, a note when the provider delivers it only in part. */
export type EpisodeOrderNotes = Record<
  (typeof TV_PROVIDER_CHOICES)[number],
  Record<(typeof EPISODE_ORDER_CHOICES)[number], { partial: boolean; note?: string }>
>;

export interface SettingsPayload {
  settings: EditableSettings;
  configFile: string;
  /** Template field name -> description. */
  fields: Record<string, string>;
  /** Formatter syntax -> description. */
  formatters: Record<string, string>;
  /** Every placeholder with its group, description, and an example. */
  fieldDocs: TemplateFieldDoc[];
  /** Field group -> heading in the placeholder reference. */
  fieldGroupLabels: Record<string, string>;
  /** Naming presets; choosing one fills in the three templates. */
  presets: NamingPreset[];
  preview: TemplatePreview;
  /** Set when config.toml could not be loaded; `settings` are then the defaults. */
  loadError: string | null;
  /** Languages offered for `metadata.language`, English first. */
  metadataLanguages: MetadataLanguageChoice[];
  /** What each TV provider can do with each episode order. */
  episodeOrderNotes: EpisodeOrderNotes;
}

export type SaveSettingsResult =
  /** `planError`: saved, but the fetched files cannot be planned with these settings (an output folder). */
  | { ok: true; planError?: string }
  | { ok: false; errors: string[]; templateErrors?: Partial<Record<keyof TemplateSet, string[]>> };

export const CONFLICT_CHOICES = ["skip", "overwrite", "auto_version"] as const;

// ---------------------------------------------------------------------------
// Correcting a match or a new name (after a fetch, while the plan is "planned")
// ---------------------------------------------------------------------------

/** What the "Change Match" dialog starts with. */
export interface MatchContext {
  fileId: number;
  /** What the fetch searched for (or the user's last search for this file). */
  query: MatchQuery;
  /** The kinds the file can be searched as: music for audio, movie or TV episode for video. */
  queryTypes: MatchQueryType[];
  /** The parsed show title, for "the other files named …". */
  parsedTitle: string;
  /** Other files with the same parsed show title (a chosen TV show can be given to them too). */
  similarCount: number;
}

/**
 * "unavailable": nothing to correct right now (no plan, a task is running,
 * the file left the list, or the plan changed since the search).
 */
export type MatchContextOutcome = { kind: "ok"; context: MatchContext } | { kind: "unavailable" };

export type MatchSearchOutcome =
  /** Choose one with `chooseMatch(searchId, index, ...)`. */
  | {
      kind: "results";
      searchId: string;
      query: MatchQuery;
      options: SelectableOption[];
      /** Music only: for each option, how many other tracks in the folder can take its album too. */
      albumCounts?: number[];
    }
  /** No metadata service is set up for this kind (no API key, or another provider chosen). */
  | { kind: "noProvider"; mediaType: MatchQueryType }
  | { kind: "error"; error: LookupErrorInfo }
  | { kind: "unavailable" };

export type ChooseMatchOutcome =
  /** `changed` files got the match; `unmatched` other files had no such episode or track and were left alone. */
  | { kind: "applied"; changed: number; unmatched: number }
  | { kind: "episodeNotFound"; season: number; episode: number }
  | { kind: "needsEpisode" }
  | { kind: "error"; error: LookupErrorInfo }
  | { kind: "unavailable" };

export interface ChooseMatchOptions {
  /**
   * For a TV show: also give it to the other files with the same parsed show
   * title. For a track: also give its album to the other tracks in the folder.
   */
  applyToSimilar: boolean;
  /** For a TV show: the episode to use, when the numbers changed after the search. */
  season?: number;
  episode?: number;
}

export type CorrectionOutcome = { kind: "applied" } | { kind: "unavailable" };

export type EditableNameOutcome = { kind: "ok"; name: EditableName } | { kind: "unavailable" };

export type SetFileNameOutcome =
  | { kind: "applied" }
  /** Refused, nothing changed. "exists": another file already has the name. */
  | { kind: "invalid"; problem: FileNameProblem | "exists"; message: string }
  | { kind: "unavailable" };
export const COVER_SIZE_CHOICES = ["w92", "w154", "w185", "w342", "w500", "w780", "original"] as const;
export const TV_PROVIDER_CHOICES = ["tvdb", "tmdb"] as const;
export const TRANSFER_MODE_CHOICES = ["move", "copy", "hardlink"] as const satisfies readonly TransferMode[];
/** Bounds of `[history] max_entries` (core's MAX_HISTORY_LIMIT). */
export const HISTORY_LIMIT_RANGE = { min: 1, max: 10_000 } as const;

/** A history entry as the History dialog lists it. */
export type HistoryEntryView = HistoryEntrySummary;
export const EPISODE_ORDER_CHOICES = ["aired", "dvd", "absolute"] as const;

// ---------------------------------------------------------------------------
// The API exposed on `window.tidytitles`
// ---------------------------------------------------------------------------

export type Unsubscribe = () => void;

export interface TidyTitlesApi {
  readonly platform: Platform;
  getState(): Promise<AppState>;
  addFilesDialog(kind: "files" | "folder"): Promise<AddResult | null>;
  /** Add dropped files and folders. */
  addPaths(paths: string[]): Promise<AddResult>;
  /**
   * Add the files and folders opened with the app (Dock, Finder's Open With,
   * the command line) that wait in main. `accept` is whether a drop would be
   * accepted right now; when it is false, or main is busy, they are refused
   * with a message. Resolves to null when nothing was added.
   */
  takeOpenedPaths(accept: boolean): Promise<AddResult | null>;
  /** The filesystem path of a dropped `File`, or "" when it has none. */
  pathForFile(file: File): string;
  removeFiles(ids: number[]): Promise<void>;
  clearFiles(): Promise<void>;
  setOptions(options: Partial<RunOptions>): Promise<void>;
  fetch(): Promise<FetchOutcome>;
  cancelFetch(): Promise<void>;
  /** Answer a selection request: an option index, or null to skip the file. */
  answerSelection(id: string, index: number | null): Promise<void>;
  /** Skip this selection request and every later one of the running fetch, which goes on. */
  skipRemainingSelections(id: string): Promise<void>;
  rename(): Promise<RenameOutcome>;
  undo(): Promise<UndoOutcome>;
  getSettings(): Promise<SettingsPayload>;
  previewTemplates(templates: TemplateSet): Promise<TemplatePreview>;
  saveSettings(settings: EditableSettings): Promise<SaveSettingsResult>;
  /** Open an https URL in the default browser. */
  openExternal(url: string): Promise<void>;
  getUpdateState(): Promise<UpdateState>;
  /** A check the user asked for: its outcome is reported, whatever it is. */
  checkForUpdates(): Promise<void>;
  /** Restart into the downloaded version. Refused while a task is running. */
  restartToUpdate(): Promise<RestartToUpdateResult>;
  /** Open the release page of the newest known version in the browser. */
  openReleasePage(): Promise<void>;
  setAutoCheckForUpdates(enabled: boolean): Promise<void>;
  /** Pick a folder in the system dialog (starting at `current` when it exists); null when canceled. */
  chooseFolder(current?: string): Promise<string | null>;
  /** The rename history, most recent first. */
  getHistory(): Promise<HistoryEntryView[]>;
  /** Undo the history entry with this timestamp (any entry, not only the last). */
  undoEntry(timestamp: string): Promise<UndoOutcome>;
  /** What to start the "Change Match" dialog with for a file. */
  getMatchContext(fileId: number): Promise<MatchContextOutcome>;
  /** Search for a file's match with the user's words. */
  searchMatches(fileId: number, query: MatchQuery): Promise<MatchSearchOutcome>;
  /** Give the searched file result `index` of search `searchId` (see `ChooseMatchOptions`). */
  chooseMatch(searchId: string, index: number, options: ChooseMatchOptions): Promise<ChooseMatchOutcome>;
  /** Stop the album lookup of a running `chooseMatch`; nothing is changed then. */
  cancelMatch(): Promise<void>;
  /** Clear a file's match, so it is left alone. */
  clearMatch(fileId: number): Promise<CorrectionOutcome>;
  /** The name a file gets, for editing. */
  getEditableName(fileId: number): Promise<EditableNameOutcome>;
  /** Set a file's new name (without extension); null goes back to the template's name. */
  setFileName(fileId: number, name: string | null): Promise<SetFileNameOutcome>;
  onUpdateState(listener: (state: UpdateState) => void): Unsubscribe;
  onState(listener: (state: AppState) => void): Unsubscribe;
  onProgress(listener: (progress: ProgressEvent | null) => void): Unsubscribe;
  onEarlyNames(listener: (event: EarlyNamesEvent) => void): Unsubscribe;
  onSelectionRequest(listener: (request: SelectionRequest) => void): Unsubscribe;
  onSelectionClosed(listener: (event: { id: string }) => void): Unsubscribe;
  onMenuCommand(listener: (command: MenuCommand) => void): Unsubscribe;
  onPathsOpened(listener: () => void): Unsubscribe;
  /** The watch folders' state, pushed on every change. */
  getWatchState(): Promise<WatchViewState>;
  onWatchState(listener: (state: WatchViewState) => void): Unsubscribe;
  /**
   * Take the files that finished arriving in the watch folders, when the
   * window would accept a drop now (`accept`). Main checks again that it is
   * idle; otherwise they keep waiting.
   */
  takeWatchArrivals(accept: boolean): Promise<WatchTakeOutcome>;
  /** Pause or resume watching (until the app quits). */
  setWatchPaused(paused: boolean): Promise<void>;
  /** Treat the files already in the watch folders (those listed completely) as new arrivals; resolves to how many. */
  processExistingWatchFiles(): Promise<number>;
  /** Try files whose lookups failed now, without waiting. */
  retryWatchNow(): Promise<void>;
  /** What the watcher did, most recent first. */
  getWatchActivity(): Promise<WatchActivityEntry[]>;
  /** Pick a folder to watch; null when canceled. */
  chooseWatchFolder(current?: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Watch folders
// ---------------------------------------------------------------------------

export const WATCH_MODE_CHOICES = ["review", "automatic"] as const satisfies readonly WatchMode[];
/** Bounds of `[watch] settle_seconds` (core's SETTLE_SECONDS_RANGE). */
export const SETTLE_SECONDS_RANGE = { min: 2, max: 3_600 } as const;
/** core's MAX_WATCH_FOLDERS. */
export const MAX_WATCH_FOLDERS = 50;

/** One line of the watch activity log. */
export interface WatchActivityEntry {
  id: number;
  /** Epoch milliseconds. */
  time: number;
  /**
   * - "renamed": renamed automatically (see the activity text for warnings)
   * - "review": added to the list for review (`reason` says why)
   * - "skipped": left alone (gone before it finished, unreadable)
   * - "retry": the lookup failed; tried again later
   * - "folder": a watch folder went missing, came back, or cannot be read
   * - "info": watching started, paused, or resumed
   */
  kind: "renamed" | "review" | "skipped" | "retry" | "folder" | "info";
  /** The file or folder. */
  path: string;
  /** The new path (renamed) or planned one (review). */
  destination?: string;
  reason?: WatchReviewReason;
  /** A sentence for display. */
  text: string;
}

/** The watch folders as the window shows them. */
export interface WatchViewState {
  /** `[watch] enabled` with at least one folder. */
  enabled: boolean;
  /** Paused by the user (until the app quits). */
  paused: boolean;
  mode: WatchMode;
  folders: WatchFolderInfo[];
  /** New files still being written or not yet unchanged for the settle period. */
  arriving: number;
  /** Downloads under temporary names. */
  temporary: number;
  /** Finished files waiting for the app to be free. */
  waiting: number;
  /** Files whose lookup failed, waiting until `retryAt` (epoch ms). */
  retrying: number;
  retryAt: number | null;
  /** Media files that were already in the folders (left alone); folders still being listed are not counted. */
  existing: number;
  /** Since the app started. */
  totals: { renamed: number; review: number; skipped: number };
  /** Entries in the activity log (grows; the renderer compares it to what it has seen). */
  activityCount: number;
  latest: WatchActivityEntry | null;
}

export type WatchTakeOutcome =
  | { kind: "nothing" }
  /** Not taken now (busy, or the window would not accept a drop); they keep waiting. */
  | { kind: "busy" }
  | { kind: "done"; renamed: number; review: number };
