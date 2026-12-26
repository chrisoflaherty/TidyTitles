/**
 * Fake metadata for the end-to-end test build and the controller tests.
 *
 * TEST CODE ONLY. Imported by `src/e2e/main.ts` (built into `out-e2e/`
 * with `--mode e2e`) and by unit tests; nothing under `src/main` imports it,
 * so the shipped app (`out/`) does not contain it. `scripts/check-build.mjs`
 * fails the production build if this marker ever appears there.
 */

import path from "node:path";
import {
  ProviderError,
  createAlbum,
  createArtist,
  createEpisode,
  createMovie,
  createParsedMusicInfo,
  createTVShow,
  createTrack,
  type Album,
  type Episode,
  type FetchFn,
  type Movie,
  type MovieProvider,
  type MusicParser,
  type MusicProvider,
  type ParsedMusicInfo,
  type Track,
  type TVProvider,
  type TVShow,
} from "@tidytitles/core";
import type { SessionOverrides } from "../main/controller";

export const E2E_FAKE_MARKER = "TIDYTITLES_E2E_FAKE_PROVIDERS";

const key = (s: string) => s.trim().toLowerCase();

export const MOVIES: Record<string, Movie[]> = {
  "the matrix": [
    createMovie({ id: 603, title: "The Matrix", originalTitle: "The Matrix", year: 1999, releaseDate: "1999-03-31", posterPath: "/matrix.jpg", overview: "A computer hacker learns about the true nature of reality." }),
    createMovie({ id: 55931, title: "The Matrix Revisited", originalTitle: "The Matrix Revisited", year: 2001, releaseDate: "2001-11-19" }),
    createMovie({ id: 624860, title: "The Matrix Resurrections", originalTitle: "The Matrix Resurrections", year: 2021, releaseDate: "2021-12-16" }),
  ],
  inception: [
    createMovie({ id: 27205, title: "Inception", originalTitle: "Inception", year: 2010, releaseDate: "2010-07-15", posterPath: "/inception.jpg" }),
  ],
  "held film": [createMovie({ id: 900, title: "Held Film", originalTitle: "Held Film", year: 2015, releaseDate: "2015-02-03" })],
  // Other words for "Change Match" searches.
  "matrix reloaded": [
    createMovie({ id: 604, title: "The Matrix Reloaded", originalTitle: "The Matrix Reloaded", year: 2003, releaseDate: "2003-05-15" }),
  ],
};

const breakingBad: TVShow = createTVShow({ id: 81189, title: "Breaking Bad", originalTitle: "Breaking Bad", year: 2008, network: "AMC", posterPath: "/bb.jpg" });
export const SHOWS: Record<string, TVShow[] | Error> = {
  "breaking bad": [breakingBad],
  "broken show": new ProviderError("TVDB API error: 503 Service Unavailable"),
};

// "The Office" finds the UK show; "The Office US" (or "Office") finds the US one.
const officeUK: TVShow = createTVShow({ id: 78107, title: "The Office", originalTitle: "The Office", year: 2001, network: "BBC Two" });
const officeUS: TVShow = createTVShow({ id: 73244, title: "The Office (US)", originalTitle: "The Office", year: 2005, network: "NBC" });
SHOWS["the office"] = [officeUK];
SHOWS["the office us"] = [officeUS];
SHOWS["office"] = [officeUS, officeUK];

function season1(show: TVShow, titles: string[]): Record<string, Episode> {
  return Object.fromEntries(
    titles.map((title, i) => [`1:${i + 1}`, createEpisode({ show, season: 1, episode: i + 1, title })]),
  );
}

/** Episodes by show id and "season:episode". */
export const EPISODE_LISTS: Record<number, Record<string, Episode>> = {
  [breakingBad.id]: {
    "1:1": createEpisode({ show: breakingBad, season: 1, episode: 1, title: "Pilot", airDate: "2008-01-20" }),
    "1:2": createEpisode({ show: breakingBad, season: 1, episode: 2, title: "Cat's in the Bag...", airDate: "2008-01-27" }),
  },
  [officeUK.id]: season1(officeUK, ["Downsize", "Work Experience", "The Quiz"]),
  [officeUS.id]: season1(officeUS, ["Pilot", "Diversity Day", "Health Care"]),
};

const queen = createArtist({ id: "0383dadf-2a4e-4d10-a46a-e9e041da8eb3", name: "Queen" });
const opera: Album = createAlbum({ id: "r-opera", title: "A Night at the Opera", artist: queen, year: 1975 });
const daftPunk = createArtist({ id: "056e4f3e-d505-4dad-8ec1-d04f521cbb56", name: "Daft Punk" });
const discovery: Album = createAlbum({ id: "r-discovery", title: "Discovery", artist: daftPunk, year: 2001 });
const alive: Album = createAlbum({ id: "r-alive", title: "Alive 2007", artist: daftPunk, year: 2007 });
/** Looking up its tracks never ends. */
const endless: Album = createAlbum({ id: "r-endless", title: "Endless", artist: daftPunk, year: 2020 });
const onAlbums = (title: string, trackNumber: number, albums: Album[]) =>
  albums.map((album) => createTrack({ id: `${album.id}-${title}`, title, artist: daftPunk, album, trackNumber }));

export const RECORDINGS: Record<string, Track[]> = {
  "bohemian rhapsody": [createTrack({ id: "rec-bohemian", title: "Bohemian Rhapsody", artist: queen, album: opera, trackNumber: 11 })],
  "one more time": [createTrack({ id: "rec-omt", title: "One More Time", artist: daftPunk, album: discovery, trackNumber: 1 })],
  "digital love": [
    createTrack({ id: "rec-dl", title: "Digital Love", artist: daftPunk, album: discovery, trackNumber: 3 }),
    createTrack({ id: "rec-dl-live", title: "Digital Love (Live)", artist: daftPunk, trackNumber: 5 }),
  ],
  "aerodynamic": onAlbums("Aerodynamic", 2, [alive, discovery, endless]),
  "crescendolls": onAlbums("Crescendolls", 5, [alive, discovery]),
  "face to face": onAlbums("Face to Face", 13, [alive, discovery]),
  "rollin and scratchin": onAlbums("Rollin and Scratchin", 7, [alive]),
};

/** Tags for the e2e music files (empty files on disk have none). */
export const MUSIC_TAGS: Record<string, Partial<ParsedMusicInfo>> = {
  "queen - bohemian rhapsody.mp3": { title: "Bohemian Rhapsody", artist: "Queen", album: "A Night at the Opera", year: 1975, trackNumber: 11 },
  "03 - basement tapes - demo.mp3": { title: "Demo", artist: "Basement Tapes", album: "Garage Sessions", year: 2019, trackNumber: 3 },
  "daft punk - one more time.flac": { title: "One More Time", artist: "Daft Punk" },
  "aerodynamic.flac": { title: "Aerodynamic", artist: "Daft Punk" },
  "crescendolls.flac": { title: "Crescendolls", artist: "Daft Punk" },
  "face to face.flac": { title: "Face to Face", artist: "Daft Punk" },
  "rollin and scratchin.flac": { title: "Rollin and Scratchin", artist: "Daft Punk" },
};

declare global {
  /** Answers the searches for "Held Film", which hang until a test calls these. */
  var __tidytitlesHeldSearches: (() => void)[] | undefined;
}

export class FakeMovieProvider implements MovieProvider {
  async searchMovie(title: string): Promise<Movie[]> {
    if (key(title) === "held film") {
      await new Promise<void>((resolve) => (globalThis.__tidytitlesHeldSearches ??= []).push(resolve));
    }
    return MOVIES[key(title)] ?? [];
  }
  async getMovie(): Promise<undefined> {
    return undefined;
  }
}

export class FakeTVProvider implements TVProvider {
  async searchShow(title: string): Promise<TVShow[]> {
    const result = SHOWS[key(title)];
    if (result instanceof Error) throw result;
    return result ?? [];
  }
  async getShow(): Promise<undefined> {
    return undefined;
  }
  async getEpisode(showId: number, season: number, episode: number): Promise<Episode | undefined> {
    return EPISODE_LISTS[showId]?.[`${season}:${episode}`];
  }
}

export class FakeMusicProvider implements MusicProvider {
  async searchRecording(title: string, artist?: string, album?: string): Promise<Track[]> {
    return (RECORDINGS[key(title)] ?? []).filter(
      (track) => (!artist || key(track.artist.name) === key(artist)) && (!album || key(track.album?.title ?? "") === key(album)),
    );
  }
  async searchRelease(): Promise<Album[]> {
    return [];
  }
  async getReleaseTracks(releaseId: string): Promise<Track[]> {
    if (releaseId === endless.id) return new Promise(() => {});
    return Object.values(RECORDINGS).flat().filter((track) => track.album?.id === releaseId);
  }
  async getRecording(): Promise<undefined> {
    return undefined;
  }
  async getRelease(): Promise<undefined> {
    return undefined;
  }
}

export class FakeMusicParser implements MusicParser {
  canRead(): boolean {
    return true;
  }
  async parse(filePath: string): Promise<ParsedMusicInfo> {
    const name = path.basename(filePath);
    return createParsedMusicInfo({ rawFilename: name, source: "tags", ...MUSIC_TAGS[key(name)] });
  }
}

/** A 1x1 JPEG, served for cover-art image URLs. */
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64",
);

declare global {
  /** Set by a test to keep cover art from arriving until it resolves. */
  var __tidytitlesE2eHoldCovers: Promise<void> | undefined;
}

/** No network in the e2e build: image URLs get a tiny JPEG, everything else fails. */
export const fakeFetch: FetchFn = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const host = new URL(url).hostname;
  if (host === "image.tmdb.org" || host === "coverartarchive.org") {
    const hold = globalThis.__tidytitlesE2eHoldCovers;
    if (hold) {
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        void hold.then(resolve);
      });
    }
    return new Response(TINY_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } });
  }
  throw new Error(`${E2E_FAKE_MARKER}: network access is disabled (${host})`);
};

export function createFakeSessionOverrides(): SessionOverrides {
  return {
    providers: {
      movieProvider: new FakeMovieProvider(),
      tvProvider: new FakeTVProvider(),
      musicProvider: new FakeMusicProvider(),
    },
    musicParser: new FakeMusicParser(),
    fetch: fakeFetch,
  };
}
