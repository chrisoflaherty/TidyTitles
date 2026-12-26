import { vi } from "vitest";
import {
  createEpisode,
  createMovie,
  createParsedInfo,
  createRenameOperation,
  createTVShow,
  type MatchedMetadata,
  type PlannedOperation,
} from "@tidytitles/core";
import type {
  AppState,
  EventPayloads,
  FileEntry,
  SettingsPayload,
  TidyTitlesApi,
  UpdateState,
  WatchViewState,
} from "../../src/shared/ipc";
import { EVENTS } from "../../src/shared/ipc";

export function file(id: number, name: string, dir = "/media"): FileEntry {
  return { id, path: `${dir}/${name}`, name, directory: dir, kind: /\.(mp3|flac)$/.test(name) ? "audio" : "video" };
}

export function op(
  f: FileEntry,
  fields: Partial<PlannedOperation> & { newName?: string; metadata?: MatchedMetadata } = {},
): PlannedOperation {
  const { newName, metadata, ...rest } = fields;
  return {
    ...createRenameOperation({
      source: f.path,
      destination: newName ? `${f.directory}/${newName}` : f.path,
      mediaFile: { path: f.path, parsedInfo: createParsedInfo({ title: f.name }), matchedMetadata: metadata },
    }),
    ...rest,
  };
}

export const matrix = createMovie({ id: 603, title: "The Matrix", originalTitle: "The Matrix", year: 1999, releaseDate: "1999-03-31" });
export const pilot = createEpisode({
  show: createTVShow({ id: 1, title: "Breaking Bad", originalTitle: "Breaking Bad", year: 2008 }),
  season: 1,
  episode: 1,
  title: "Pilot",
});

export function appState(over: Partial<AppState> = {}): AppState {
  return {
    files: [],
    operations: null,
    plan: "none",
    busy: null,
    fetchId: 0,
    options: { mediaType: "auto", provider: "auto", recursive: true, coverArt: false, transferMode: "move" },
    providerChoices: ["auto", "tmdb", "tvdb", "musicbrainz"],
    apiKeys: { tmdb: true, tvdb: true },
    lastRename: null,
    status: { text: "Ready", tone: "info" },
    coverArt: null,
    configError: null,
    configFile: "/config/config.toml",
    platform: "darwin",
    output: { movie: "", tv: "", music: "" },
    writeMetadata: { musicTags: false, nfo: false },
    ...over,
  };
}

export function settingsPayload(): SettingsPayload {
  return {
    settings: {
      templates: { movie: "{title} ({year})", tv: "{title} - S{season2}E{episode2}", music: "{artist}/{title}" },
      api: { tmdbApiKey: "tmdb-secret", tvdbApiKey: "", tvdbPin: "" },
      associatedFiles: { enabled: true, subtitles: true, nfo: true, images: true },
      coverArt: { enabled: false, filename: "poster.jpg", musicFilename: "cover.jpg", overwrite: false, size: "w500" },
      conflictResolution: "skip",
      tvProvider: "tvdb",
      output: { movie: "", tv: "", music: "", transferMode: "move" },
      history: { maxEntries: 200 },
      tv: { episodeOrder: "aired" },
      metadata: { language: "en-US", pickExactMatch: false },
      writeMetadata: { musicTags: false, nfo: false },
      watch: { enabled: false, folders: [], recursive: true, mode: "review", settleSeconds: 10 },
    },
    configFile: "/config/config.toml",
    fields: { title: "Title", year: "Year" },
    formatters: { lower: "Lowercase" },
    fieldDocs: [
      { field: "title", group: "common", description: "Title", example: "The Matrix" },
      { field: "quality", group: "release", description: "Video quality", example: "1080p" },
    ],
    fieldGroupLabels: { common: "Any type", release: "From the original file name" },
    presets: [
      {
        id: "default",
        name: "TidyTitles",
        description: "TidyTitles' own default.",
        templates: { movie: "{title} ({year})", tv: "{title} - S{season2}E{episode2}", music: "{artist}/{title}" },
        sources: [],
      },
      {
        id: "plex",
        name: "Plex",
        description: "Plex naming.",
        templates: { movie: "{title} ({year})/{title} ({year})", tv: "{title}/Season {season2}/{title} - s{season2}e{episode2}", music: "{album_artist}/{album}/{track2} - {title}" },
        sources: ["https://support.plex.tv/"],
      },
    ],
    preview: {
      movie: { preview: "The Matrix (1999).mkv", errors: [] },
      tv: { preview: "Breaking Bad - S01E01.mkv", errors: [] },
      music: { preview: "Pink Floyd/Comfortably Numb.flac", errors: [] },
    },
    loadError: null,
    metadataLanguages: [
      { code: "en-US", name: "English" },
      { code: "de-DE", name: "German" },
      { code: "ja-JP", name: "Japanese" },
    ],
    episodeOrderNotes: {
      tvdb: { aired: { partial: false }, dvd: { partial: false }, absolute: { partial: false } },
      tmdb: {
        aired: { partial: false },
        dvd: { partial: true, note: "TMDB has DVD order only for shows with a DVD episode group; files of other shows are left unmatched." },
        absolute: { partial: false, note: "TMDB uses the show's Absolute episode group, or counts the aired episodes in order when it has none." },
      },
    },
  };
}

export function updateState(over: Partial<UpdateState> = {}): UpdateState {
  return {
    status: { kind: "idle" },
    capability: { kind: "self" },
    currentVersion: "0.2.0-beta.2",
    autoCheck: true,
    manual: false,
    checkId: 0,
    ...over,
  };
}

type Listener = (payload: never) => void;

/** A fake preload API with an event emitter for main-process events. */
export function createFakeApi(state: AppState = appState(), updates: UpdateState = updateState()) {
  const listeners = new Map<string, Set<Listener>>();
  const on = (channel: string) => (listener: Listener) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(listener);
    return () => listeners.get(channel)!.delete(listener);
  };
  const api = {
    platform: "darwin",
    getState: vi.fn<TidyTitlesApi["getState"]>(async () => state),
    addFilesDialog: vi.fn<TidyTitlesApi["addFilesDialog"]>(async () => null),
    addPaths: vi.fn<TidyTitlesApi["addPaths"]>(async () => ({ added: 0, total: 0 })),
    takeOpenedPaths: vi.fn<TidyTitlesApi["takeOpenedPaths"]>(async () => null),
    pathForFile: vi.fn<TidyTitlesApi["pathForFile"]>((f: File) => `/dropped/${f.name}`),
    removeFiles: vi.fn<TidyTitlesApi["removeFiles"]>(async () => undefined),
    clearFiles: vi.fn<TidyTitlesApi["clearFiles"]>(async () => undefined),
    setOptions: vi.fn<TidyTitlesApi["setOptions"]>(async () => undefined),
    fetch: vi.fn<TidyTitlesApi["fetch"]>(async () => ({ kind: "canceled" })),
    cancelFetch: vi.fn<TidyTitlesApi["cancelFetch"]>(async () => undefined),
    answerSelection: vi.fn<TidyTitlesApi["answerSelection"]>(async () => undefined),
    skipRemainingSelections: vi.fn<TidyTitlesApi["skipRemainingSelections"]>(async () => undefined),
    rename: vi.fn<TidyTitlesApi["rename"]>(async () => ({ kind: "nothing" })),
    undo: vi.fn<TidyTitlesApi["undo"]>(async () => ({ kind: "busy" })),
    getSettings: vi.fn<TidyTitlesApi["getSettings"]>(async () => settingsPayload()),
    previewTemplates: vi.fn<TidyTitlesApi["previewTemplates"]>(async () => settingsPayload().preview),
    saveSettings: vi.fn<TidyTitlesApi["saveSettings"]>(async () => ({ ok: true })),
    openExternal: vi.fn<TidyTitlesApi["openExternal"]>(async () => undefined),
    getUpdateState: vi.fn<TidyTitlesApi["getUpdateState"]>(async () => updates),
    checkForUpdates: vi.fn<TidyTitlesApi["checkForUpdates"]>(async () => undefined),
    restartToUpdate: vi.fn<TidyTitlesApi["restartToUpdate"]>(async () => "restarting"),
    openReleasePage: vi.fn<TidyTitlesApi["openReleasePage"]>(async () => undefined),
    setAutoCheckForUpdates: vi.fn<TidyTitlesApi["setAutoCheckForUpdates"]>(async () => undefined),
    chooseFolder: vi.fn<TidyTitlesApi["chooseFolder"]>(async () => null),
    getHistory: vi.fn<TidyTitlesApi["getHistory"]>(async () => []),
    undoEntry: vi.fn<TidyTitlesApi["undoEntry"]>(async () => ({ kind: "busy" })),
    getMatchContext: vi.fn<TidyTitlesApi["getMatchContext"]>(async () => ({ kind: "unavailable" })),
    searchMatches: vi.fn<TidyTitlesApi["searchMatches"]>(async () => ({ kind: "unavailable" })),
    chooseMatch: vi.fn<TidyTitlesApi["chooseMatch"]>(async () => ({ kind: "unavailable" })),
    cancelMatch: vi.fn<TidyTitlesApi["cancelMatch"]>(async () => {}),
    clearMatch: vi.fn<TidyTitlesApi["clearMatch"]>(async () => ({ kind: "applied" })),
    getEditableName: vi.fn<TidyTitlesApi["getEditableName"]>(async () => ({ kind: "unavailable" })),
    setFileName: vi.fn<TidyTitlesApi["setFileName"]>(async () => ({ kind: "applied" })),
    onUpdateState: on(EVENTS.updateState),
    onState: on(EVENTS.state),
    onProgress: on(EVENTS.progress),
    onEarlyNames: on(EVENTS.earlyNames),
    onSelectionRequest: on(EVENTS.selectionRequest),
    onSelectionClosed: on(EVENTS.selectionClosed),
    onMenuCommand: on(EVENTS.menuCommand),
    onPathsOpened: on(EVENTS.pathsOpened),
    getWatchState: vi.fn<TidyTitlesApi["getWatchState"]>(async () => watchViewState()),
    onWatchState: on(EVENTS.watchState),
    takeWatchArrivals: vi.fn<TidyTitlesApi["takeWatchArrivals"]>(async () => ({ kind: "nothing" })),
    setWatchPaused: vi.fn<TidyTitlesApi["setWatchPaused"]>(async () => undefined),
    processExistingWatchFiles: vi.fn<TidyTitlesApi["processExistingWatchFiles"]>(async () => 0),
    retryWatchNow: vi.fn<TidyTitlesApi["retryWatchNow"]>(async () => undefined),
    getWatchActivity: vi.fn<TidyTitlesApi["getWatchActivity"]>(async () => []),
    chooseWatchFolder: vi.fn<TidyTitlesApi["chooseWatchFolder"]>(async () => null),
  } satisfies TidyTitlesApi;

  const emit = <K extends keyof EventPayloads>(channel: K, payload: EventPayloads[K]) => {
    for (const l of listeners.get(channel) ?? []) (l as (p: EventPayloads[K]) => void)(payload);
  };
  Object.defineProperty(window, "tidytitles", { value: api, configurable: true });
  return { api, emit };
}

/** A watch state (watching off unless overridden). */
export function watchViewState(over: Partial<WatchViewState> = {}): WatchViewState {
  return {
    enabled: false,
    paused: false,
    mode: "review",
    folders: [],
    arriving: 0,
    temporary: 0,
    waiting: 0,
    retrying: 0,
    retryAt: null,
    existing: 0,
    totals: { renamed: 0, review: 0, skipped: 0 },
    activityCount: 0,
    latest: null,
    ...over,
  };
}
