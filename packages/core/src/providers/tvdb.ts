/** TVDB API client for TV show metadata. */

import { DEFAULT_EPISODE_ORDER, type EpisodeOrder } from "../episodeOrder";
import {
  AuthenticationError,
  ConnectionError,
  EpisodeOrderUnavailableError,
  ProviderError,
  RateLimitError,
} from "../errors";
import { DEFAULT_METADATA_LANGUAGE, tvdbLanguageCode } from "../languages";
import { createEpisode, createTVShow, type Episode, type TVShow } from "../models";
import { ConnectionBreaker, type ConnectionBreakerOptions } from "./breaker";
import type { FetchFn, TVProvider } from "./base";
import { RunMemo } from "./memo";
import {
  buildUrl,
  DEFAULT_TIMEOUT_MS,
  isRecord,
  malformed,
  optionalArray,
  optionalString,
  parseIsoDate,
  pyInt,
  InflightRequests,
  KeyRefusal,
  readJson,
  requestKey,
  requireNumber,
  requireObject,
  requireString,
  sendRequest,
  sendWithRateLimitRetry,
  truthy,
  yearPrefix,
  type JsonObject,
  type QueryParams,
  type RateLimitRetryOptions,
  type ResponseCache,
} from "./util";

const LABEL = "TVDB";

const INVALID_KEY_MESSAGE = "Invalid TVDB API key";

export interface TVDBClientOptions {
  /** TVDB API key. */
  apiKey: string;
  /** Optional subscriber PIN for extended access, sent with the login request. */
  pin?: string;
  /** Optional response cache. */
  cache?: ResponseCache;
  /** Fetch implementation (default `globalThis.fetch`). */
  fetch?: FetchFn;
  /** Per-request timeout in milliseconds (default 30,000). */
  timeoutMs?: number;
  /** When to stop waiting for a server that cannot be reached (see `ConnectionBreaker`). */
  breaker?: ConnectionBreakerOptions;
  /** Retries for HTTP 429 (default: 2 retries, honoring `Retry-After` up to 10 s). */
  rateLimitRetry?: RateLimitRetryOptions;
  /**
   * Metadata language, as stored in settings ("en-US", "de-DE"; default
   * "en-US"). Series and episode names use TVDB's translation in this
   * language, then English, then the original name.
   */
  language?: string;
  /** Episode order for season/episode numbers (default "aired"). */
  episodeOrder?: EpisodeOrder;
}

/** TVDB season types (`/series/{id}/episodes/{season-type}`) for each order. */
export const TVDB_SEASON_TYPES: Readonly<Record<EpisodeOrder, string>> = {
  aired: "official",
  dvd: "dvd",
  absolute: "absolute",
};

/** Most pages read from one episode listing. */
export const TVDB_MAX_PAGES = 100;

/** Air dates of one show asked for one at a time before the whole listing is read. */
export const TVDB_DATE_QUERIES_PER_SHOW = 2;

/** Client for TheTVDB API v4. */
export class TVDBClient implements TVProvider {
  static readonly BASE_URL = "https://api4.thetvdb.com/v4";
  static readonly PROVIDER_NAME = "tvdb";

  private readonly apiKey: string;
  private readonly pin?: string;
  private readonly cache?: ResponseCache;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly rateLimitRetry: RateLimitRetryOptions;
  private readonly inflight = new InflightRequests<JsonObject>();
  private token?: string;
  private pendingLogin?: Promise<string>;
  /** Set by a rejected login only; a 401 on another endpoint is about the token. */
  readonly keyRefusal = new KeyRefusal();
  /** Listings, series records, and translations, once per client (one run). */
  private readonly memo = new RunMemo();
  /** TVDB language codes to try for names, in order: the setting, then English. */
  private readonly languages: string[];
  readonly episodeOrder: EpisodeOrder;
  /** Air date lookups per show in this run (see `getEpisodeByAirDate`). */
  private readonly dateLookups = new Map<number, number>();
  /** Episodes by air date, for each listing the memo holds (see `episodesByAirDate`). */
  private readonly airDateIndexes = new WeakMap<JsonObject[], Map<string, JsonObject>>();

  constructor(options: TVDBClientOptions) {
    this.apiKey = options.apiKey;
    this.pin = options.pin;
    this.cache = options.cache;
    this.fetchFn = new ConnectionBreaker(options.breaker).wrap(options.fetch ?? globalThis.fetch);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.rateLimitRetry = options.rateLimitRetry ?? {};
    const language = tvdbLanguageCode(options.language ?? DEFAULT_METADATA_LANGUAGE);
    this.languages = language === "eng" ? ["eng"] : [language, "eng"];
    this.episodeOrder = options.episodeOrder ?? DEFAULT_EPISODE_ORDER;
  }

  /** The TVDB language code names are requested in ("eng", "deu"). */
  get language(): string {
    return this.languages[0]!;
  }

  /** True once a bearer token has been obtained. */
  get isAuthenticated(): boolean {
    return this.token !== undefined;
  }

  /**
   * Log in to TVDB and store a new bearer token. Requests call this lazily
   * on first use; call it directly to validate the key up front (the Python
   * client did this when entering its async context).
   */
  async authenticate(): Promise<void> {
    await this.startLogin();
  }

  /** Start a login, store its token on success, and share it with concurrent callers. */
  private startLogin(): Promise<string> {
    const login = this.login().then(
      (token) => {
        this.token = token;
        return token;
      },
    );
    this.pendingLogin = login;
    const clear = (): void => {
      if (this.pendingLogin === login) this.pendingLogin = undefined;
    };
    login.then(clear, clear);
    return login;
  }

  private async login(): Promise<string> {
    const body: Record<string, string> = { apikey: this.apiKey };
    if (this.pin) body.pin = this.pin;

    const response = await sendRequest(
      this.fetchFn,
      `${TVDBClient.BASE_URL}/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      LABEL,
      this.timeoutMs,
    );

    if (response.status === 401) {
      this.keyRefusal.refuse();
      throw new AuthenticationError(INVALID_KEY_MESSAGE);
    }
    if (response.status >= 400) {
      throw new ProviderError(`TVDB authentication failed: ${response.status}`);
    }

    const data = requireObject(await readJson(response, LABEL), LABEL, "login response");
    const inner = requireObject(data.data, LABEL, "login data");
    return requireString(inner, "token", LABEL);
  }

  /** The current token, logging in first if needed (one login shared by concurrent callers). */
  private ensureToken(): Promise<string> {
    if (this.token !== undefined) return Promise.resolve(this.token);
    if (this.keyRefusal.isRefused) return Promise.reject(new AuthenticationError(INVALID_KEY_MESSAGE));
    return this.pendingLogin ?? this.startLogin();
  }

  private async request(endpoint: string, params: QueryParams = {}): Promise<JsonObject> {
    const cached = this.cache?.get(TVDBClient.PROVIDER_NAME, endpoint, params);
    if (cached !== undefined && cached !== null) {
      return requireObject(cached, LABEL, "cached response");
    }

    // Log in only when a request goes out: cached responses need no token.
    return this.inflight.run(requestKey(endpoint, params), async () =>
      this.fetchJson(endpoint, params, await this.ensureToken().catch(loginFailure)),
    );
  }

  private async fetchJson(endpoint: string, params: QueryParams, token: string): Promise<JsonObject> {
    const response = await sendWithRateLimitRetry(
      () =>
        sendRequest(
          this.fetchFn,
          buildUrl(TVDBClient.BASE_URL, endpoint, params),
          {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          },
          LABEL,
          this.timeoutMs,
        ),
      this.rateLimitRetry,
    );

    if (response.status === 401) throw new AuthenticationError("TVDB token expired or invalid");
    if (response.status === 429) throw new RateLimitError("TVDB rate limit exceeded");
    if (response.status >= 400) throw new ProviderError(`TVDB API error: ${response.status}`);

    const data = requireObject(await readJson(response, LABEL), LABEL, "response");
    this.cache?.set(TVDBClient.PROVIDER_NAME, endpoint, params, data);
    return data;
  }

  /** Search for TV shows by title, optionally narrowed by year. */
  async searchShow(title: string, year?: number): Promise<TVShow[]> {
    const params: QueryParams = { query: title, type: "series" };
    if (year) params.year = year;

    const data = await this.request("/search", params);
    return optionalArray(data.data, LABEL, "data").map((raw) => {
      const item = requireObject(raw, LABEL, "search result");

      const rawId = truthy(item.tvdb_id) ? item.tvdb_id : item.id;
      const id = typeof rawId === "string" ? strictInt(rawId, "tvdb_id") : rawId;
      if (typeof id !== "number") malformed(LABEL, 'missing "tvdb_id"');

      const original = optionalString(item.name) ?? optionalString(item.title) ?? "";
      const name = this.pickTranslation(item.translations) ?? original;
      const imageUrl = optionalString(item.image_url);
      const thumbnail = optionalString(item.thumbnail);

      return createTVShow({
        id,
        title: name,
        originalTitle: original || name,
        year: truthy(item.year) ? strictInt(item.year, "year") : yearPrefix(item.first_air_time) ?? 0,
        network: optionalString(item.network),
        status: optionalString(item.status),
        genres: [],
        posterPath: imageUrl || thumbnail,
        provider: TVDBClient.PROVIDER_NAME,
      });
    });
  }

  /** Get TV show details by ID, or `undefined` if the server refuses the request. */
  async getShow(showId: number): Promise<TVShow | undefined> {
    const item = await this.seriesRecord(showId);
    if (!item) return undefined;

    const year = truthy(item.year) ? strictInt(item.year, "year") : yearPrefix(item.firstAired) ?? 0;
    const genres = optionalArray(item.genres, LABEL, "genres").map((g) =>
      requireString(requireObject(g, LABEL, "genre"), "name", LABEL),
    );

    const id = requireNumber(item, "id", LABEL);
    const original = optionalString(item.name) ?? "";
    const name = await this.seriesName(showId, item, original);
    const network = isRecord(item.originalNetwork) ? optionalString(item.originalNetwork.name) : undefined;
    const status = isRecord(item.status)
      ? optionalString(item.status.name)
      : optionalString(item.status);

    return createTVShow({
      id,
      title: name,
      originalTitle: optionalString(item.originalName) ?? (original || name),
      year,
      network,
      status,
      genres,
      posterPath: optionalString(item.image),
      provider: TVDBClient.PROVIDER_NAME,
    });
  }

  /**
   * Get episode details in the configured order. Fetches the show, then the
   * season's listing (every page, once per run), and returns the matching
   * episode or `undefined`.
   *
   * In absolute order the episode number is the absolute number (the season
   * is ignored, except season 0 for specials, which keep aired numbers).
   *
   * @throws EpisodeOrderUnavailableError when the show has no episodes in
   *   the configured DVD or absolute order.
   */
  async getEpisode(
    showId: number,
    season: number,
    episode: number,
  ): Promise<Episode | undefined> {
    const show = await this.getShow(showId);
    if (!show) return undefined;

    if (this.episodeOrder === "absolute" && season !== 0) {
      return this.absoluteEpisode(show, episode);
    }
    const type =
      this.episodeOrder === "absolute" ? TVDB_SEASON_TYPES.aired : TVDB_SEASON_TYPES[this.episodeOrder];
    const listing = await this.listEpisodes(showId, type, { season });
    if (listing === undefined) return undefined;
    const raw = listing.find((ep) => ep.seasonNumber === season && ep.number === episode);
    if (!raw) {
      if (listing.length === 0) await this.requireOrder(show, type);
      return undefined;
    }
    return this.toEpisode(show, type, raw);
  }

  /**
   * The episode that aired on `airDate` ("YYYY-MM-DD"), with its aired
   * numbers. A regular episode wins over a special on the same day.
   *
   * The first dates of a show are asked for one at a time (the `airDate`
   * filter, one request each); from the third on, the show's whole aired
   * listing is read once and shared, so a folder of a daily show costs a
   * few requests rather than one per file.
   */
  async getEpisodeByAirDate(showId: number, airDate: string): Promise<Episode | undefined> {
    const show = await this.getShow(showId);
    if (!show) return undefined;
    const type = TVDB_SEASON_TYPES.aired;
    const lookups = (this.dateLookups.get(showId) ?? 0) + 1;
    this.dateLookups.set(showId, lookups);
    const filter: QueryParams = lookups > TVDB_DATE_QUERIES_PER_SHOW ? {} : { airDate };
    const listing = await this.listEpisodes(showId, type, filter);
    if (listing === undefined) return undefined;
    // The filter is applied here too, in case the server ignores it.
    const raw = this.episodesByAirDate(listing).get(airDate);
    return raw ? this.toEpisode(show, type, raw) : undefined;
  }

  /**
   * The episode of each air date in a listing: the first regular one, else
   * the first special. Built once per listing: a daily show has thousands of
   * episodes, and every date-named file asks for one.
   */
  private episodesByAirDate(listing: JsonObject[]): Map<string, JsonObject> {
    let index = this.airDateIndexes.get(listing);
    if (!index) {
      index = new Map();
      for (const ep of listing) {
        const date = parseIsoDate(ep.aired);
        if (date === undefined) continue;
        const found = index.get(date);
        if (!found || (found.seasonNumber === 0 && ep.seasonNumber !== 0)) index.set(date, ep);
      }
      this.airDateIndexes.set(listing, index);
    }
    return index;
  }

  /** The episode with an absolute number, numbered in the configured order. */
  async getEpisodeByAbsoluteNumber(
    showId: number,
    absoluteNumber: number,
  ): Promise<Episode | undefined> {
    const show = await this.getShow(showId);
    if (!show) return undefined;
    return this.absoluteEpisode(show, absoluteNumber);
  }

  /**
   * Find an absolute number. In absolute order: number N of TVDB's
   * absolute listing. Otherwise: the episode whose `absoluteNumber` is N in
   * the configured order's listing, or, when that listing has no absolute
   * numbers, the episode at N in the absolute listing, found by id.
   */
  private async absoluteEpisode(show: TVShow, absoluteNumber: number): Promise<Episode | undefined> {
    const absoluteType = TVDB_SEASON_TYPES.absolute;
    const findInAbsolute = async (): Promise<JsonObject | undefined> => {
      const listing = await this.listEpisodes(show.id, absoluteType);
      if (listing === undefined) return undefined;
      const raw = listing.find((ep) => ep.number === absoluteNumber && ep.seasonNumber !== 0);
      if (!raw && listing.length === 0 && this.episodeOrder === "absolute") {
        await this.requireOrder(show, absoluteType);
      }
      return raw;
    };

    if (this.episodeOrder === "absolute") {
      const raw = await findInAbsolute();
      if (!raw) return undefined;
      const episode = await this.toEpisode(show, absoluteType, raw);
      return { ...episode, season: 1, episode: absoluteNumber, absoluteNumber };
    }

    const type = TVDB_SEASON_TYPES[this.episodeOrder];
    const listing = await this.listEpisodes(show.id, type);
    if (listing === undefined) return undefined;
    if (listing.length === 0) {
      await this.requireOrder(show, type);
      return undefined;
    }
    let raw = listing.find((ep) => ep.absoluteNumber === absoluteNumber && ep.seasonNumber !== 0);
    if (!raw && !listing.some((ep) => typeof ep.absoluteNumber === "number" && ep.absoluteNumber > 0)) {
      const inAbsolute = await findInAbsolute();
      if (inAbsolute && isEpisodeId(inAbsolute.id)) raw = listing.find((ep) => ep.id === inAbsolute.id);
    }
    if (!raw) return undefined;
    const episode = await this.toEpisode(show, type, raw);
    return { ...episode, absoluteNumber };
  }

  /** Throw when the show has no episodes at all in a season type other than aired. */
  private async requireOrder(show: TVShow, type: string): Promise<void> {
    if (type === TVDB_SEASON_TYPES.aired) return;
    const firstPage = await this.firstPage(`/series/${show.id}/episodes/${type}`).catch(optionalLookupFailure);
    if (firstPage && !episodesOf(firstPage)?.length) {
      const order = type === TVDB_SEASON_TYPES.dvd ? "DVD" : "absolute";
      throw new EpisodeOrderUnavailableError(
        TVDBClient.PROVIDER_NAME,
        type === TVDB_SEASON_TYPES.dvd ? "dvd" : "absolute",
        `TVDB has no ${order} order for ${show.title || `series ${show.id}`}`,
      );
    }
  }

  /** An order check and a complete listing share the unfiltered first page. */
  private firstPage(endpoint: string): Promise<JsonObject> {
    return this.memo.run(`first:${endpoint}`, () => this.request(endpoint, { page: 0 }));
  }

  private listEpisodes(showId: number, type: string, filter: QueryParams = {}): Promise<JsonObject[] | undefined> {
    const endpoint = `/series/${showId}/episodes/${type}`;
    return this.memo.run(`list:${requestKey(endpoint, filter)}`, () =>
      this.readListing(endpoint, filter),
    ).catch(optionalLookupFailure);
  }

  private async readListing(endpoint: string, filter: QueryParams = {}): Promise<JsonObject[]> {
    const all: JsonObject[] = [];
    for (let page = 0; page < TVDB_MAX_PAGES; page++) {
      const data = page === 0 && Object.keys(filter).length === 0
        ? await this.firstPage(endpoint)
        : await this.request(endpoint, { page, ...filter });
      const episodes = episodesOf(data);
      if (!episodes?.length) break;
      all.push(...episodes);
      if (!hasNextPage(data)) break;
    }
    return all;
  }

  /** The `/series/{id}` record, once per run. Only a request the server refuses counts as a miss. */
  private async seriesRecord(showId: number): Promise<JsonObject | undefined> {
    const data = await this.memo.run(`series:${showId}`, () => this.request(`/series/${showId}`)).catch((error) => {
      if (error instanceof ProviderError && !(error instanceof ConnectionError) && !loginFailures.has(error)) return undefined;
      throw error;
    });
    if (!data) return undefined;
    return data.data == null ? {} : requireObject(data.data, LABEL, "data");
  }

  /** The first non-empty name in `translations` (a search result's map) for our languages. */
  private pickTranslation(translations: unknown): string | undefined {
    if (!isRecord(translations)) return undefined;
    for (const language of this.languages) {
      const name = optionalString(translations[language])?.trim();
      if (name) return name;
    }
    return undefined;
  }

  /**
   * The series name in our language: the original name when it is already
   * in that language, else the translation, else the English translation,
   * else the original name. Languages the record lists as untranslated
   * (`nameTranslations`) are not requested.
   */
  private async seriesName(showId: number, item: JsonObject, original: string): Promise<string> {
    const originalLanguage = optionalString(item.originalLanguage);
    const available = stringList(item.nameTranslations);
    for (const language of this.languages) {
      if (language === originalLanguage && original) return original;
      if (available && !available.includes(language)) continue;
      const name = await this.translatedName(`/series/${showId}/translations/${language}`);
      if (name) return name;
    }
    return original;
  }

  /** `data.name` of a translation record, once per run; `undefined` when missing or empty. */
  private translatedName(endpoint: string): Promise<string | undefined> {
    return this.memo.run(`translation:${endpoint}`, async () => {
      const data = await this.request(endpoint);
      return isRecord(data.data) ? optionalString(data.data.name)?.trim() || undefined : undefined;
    }).catch(optionalLookupFailure);
  }

  /** Episode names by id from the translated listing, once per run. */
  private translatedEpisodeNames(
    showId: number,
    type: string,
    language: string,
  ): Promise<Map<number | string, string> | undefined> {
    return this.memo.run(`names:${showId}:${type}:${language}`, async () => {
      const listing = await this.readListing(`/series/${showId}/episodes/${type}/${language}`);
      if (listing.length === 0) return undefined;
      const names = new Map<number | string, string>();
      for (const ep of listing) {
        const name = optionalString(ep.name)?.trim();
        if (name && isEpisodeId(ep.id)) names.set(ep.id, name);
      }
      return names;
    }).catch(optionalLookupFailure);
  }

  /**
   * An episode's name in our language, falling back to English, then the
   * original name, then "Episode N". Uses the translated listing (one
   * request per page for the whole show), or the episode's own translation
   * record when the listing has no episodes.
   */
  private async episodeName(show: TVShow, type: string, raw: JsonObject): Promise<string> {
    const original = optionalString(raw.name)?.trim() ?? "";
    const fallback = original || `Episode ${String(raw.number ?? "")}`.trim();
    if (!isEpisodeId(raw.id)) return fallback;
    const series = await this.seriesRecord(show.id);
    const originalLanguage = series ? optionalString(series.originalLanguage) : undefined;
    const available = stringList(raw.nameTranslations);
    for (const language of this.languages) {
      if (language === originalLanguage && original) return original;
      if (available && !available.includes(language)) continue;
      // Without translation data, an English user keeps the default name.
      if (!available && language === "eng" && original) return original;
      const names = await this.translatedEpisodeNames(show.id, type, language);
      const name = names
        ? names.get(raw.id)
        : await this.translatedName(`/episodes/${raw.id}/translations/${language}`);
      if (name) return name;
    }
    return fallback;
  }

  private async toEpisode(show: TVShow, type: string, raw: JsonObject): Promise<Episode> {
    const season = typeof raw.seasonNumber === "number" ? raw.seasonNumber : 0;
    const number = typeof raw.number === "number" ? raw.number : 0;
    const absolute =
      typeof raw.absoluteNumber === "number" && raw.absoluteNumber > 0 ? raw.absoluteNumber : undefined;
    return createEpisode({
      show,
      season,
      episode: number,
      title: await this.episodeName(show, type, raw),
      airDate: parseIsoDate(raw.aired),
      overview: optionalString(raw.overview),
      ...(absolute !== undefined ? { absoluteNumber: absolute } : {}),
    });
  }
}

/** Python `int(value)` where the Python code did not guard it: failure is malformed. */
function strictInt(value: unknown, field: string): number {
  const result = pyInt(value);
  if (result === undefined) malformed(LABEL, `"${field}" is not an integer`);
  return result;
}

/** The `data.episodes` of a listing page, or `undefined` when there is none. */
function episodesOf(data: JsonObject): JsonObject[] | undefined {
  const inner = data.data == null ? {} : requireObject(data.data, LABEL, "data");
  if (inner.episodes == null) return undefined;
  return optionalArray(inner.episodes, LABEL, "episodes").map((raw) =>
    requireObject(raw, LABEL, "episode"),
  );
}

/** True when a listing page links to a next page (`links.next`). */
function hasNextPage(data: JsonObject): boolean {
  return isRecord(data.links) && typeof data.links.next === "string" && data.links.next !== "";
}

function isEpisodeId(id: unknown): id is number | string {
  if (typeof id === "number") return Number.isSafeInteger(id) && id > 0;
  return typeof id === "string" && /^[1-9]\d*$/.test(id);
}

/**
 * Errors from a login that a request needed. With part of a show cached, any
 * request can be the first to log in, so optional lookups must not take a
 * failed login for a missing show, episode, or translation.
 */
const loginFailures = new WeakSet<Error>();

function loginFailure(error: unknown): never {
  if (error instanceof Error) loginFailures.add(error);
  throw error;
}

/**
 * Preserve optional lookups' fallback behavior after the memo has evicted a
 * failed request. A lost connection stays an error: it says nothing about the show.
 */
function optionalLookupFailure(error: unknown): undefined {
  if (
    error instanceof AuthenticationError ||
    error instanceof RateLimitError ||
    error instanceof ConnectionError ||
    !(error instanceof ProviderError)
  ) {
    throw error;
  }
  if (loginFailures.has(error)) throw error;
  return undefined;
}

/** An array of strings (`nameTranslations`), or `undefined` when absent or not one. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
}
