/** Provider interfaces for metadata APIs. */

import type { Album, Episode, Movie, Track, TVShow } from "../models";

/**
 * The fetch implementation providers use for HTTP. Every provider accepts one
 * through its constructor options (defaulting to `globalThis.fetch`) so tests
 * can supply a mock.
 */
export type FetchFn = typeof globalThis.fetch;

/** What every provider may say about its requests. */
export interface RequestingProvider {
  /**
   * Optional: true when the provider sends every request through
   * `throughRequestGate`, so the rename service limits the requests
   * themselves. Without it a whole lookup counts as one request, even while
   * it only waits for a request it shares with other lookups.
   */
  readonly gatesRequests?: boolean;
}

/** Movie metadata provider. */
export interface MovieProvider extends RequestingProvider {
  /** Search for movies by title and optional year. */
  searchMovie(title: string, year?: number): Promise<Movie[]>;
  /** Get movie details by ID. */
  getMovie(movieId: number): Promise<Movie | undefined>;
}

/** TV show metadata provider. */
export interface TVProvider extends RequestingProvider {
  /** Search for TV shows by title and optional year. */
  searchShow(title: string, year?: number): Promise<TVShow[]>;
  /** Get TV show details by ID. */
  getShow(showId: number): Promise<TVShow | undefined>;
  /** Get episode details. */
  getEpisode(
    showId: number,
    season: number,
    episode: number,
  ): Promise<Episode | undefined>;
  /**
   * Optional: the episode that aired on a date ("YYYY-MM-DD"), for
   * date-based shows. Returned with its aired season and episode numbers.
   */
  getEpisodeByAirDate?(showId: number, airDate: string): Promise<Episode | undefined>;
  /**
   * Optional: the episode with an absolute number (anime-style files with
   * no season), numbered in the provider's configured episode order.
   */
  getEpisodeByAbsoluteNumber?(showId: number, absoluteNumber: number): Promise<Episode | undefined>;
}

/** Music metadata provider. */
export interface MusicProvider extends RequestingProvider {
  /** Search for recordings (tracks) by title and optional artist/album. */
  searchRecording(
    title: string,
    artist?: string,
    album?: string,
  ): Promise<Track[]>;
  /** Search for releases (albums) by title and optional artist. */
  searchRelease(album: string, artist?: string): Promise<Album[]>;
  /** Get recording details by MusicBrainz ID. */
  getRecording(recordingId: string): Promise<Track | undefined>;
  /** Get release details by MusicBrainz ID. */
  getRelease(releaseId: string): Promise<Album | undefined>;
  /**
   * Optional: the tracks of a release, in order. Lets the rename service
   * verify a whole album with one lookup instead of one search per track.
   * Throws on provider errors.
   */
  getReleaseTracks?(releaseId: string): Promise<Track[]>;
}
