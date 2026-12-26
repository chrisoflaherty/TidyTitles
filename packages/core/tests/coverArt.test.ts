import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoverArtDownloader } from "../src/coverArt";
import {
  createAlbum,
  createArtist,
  createEpisode,
  createMovie,
  createParsedInfo,
  createRenameOperation,
  createTrack,
  createTVShow,
  type MatchedMetadata,
  type RenameOperation,
} from "../src/models";
import type { FetchFn } from "../src/providers/base";

let tmpdir: string;

beforeEach(async () => {
  tmpdir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-art-"));
});

afterEach(async () => {
  await rm(tmpdir, { recursive: true, force: true });
});

function image(contentType = "image/jpeg", body = "IMG", status = 200): Response {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

/** A fetch mock that answers every request with `respond(url)`. */
function mockFetch(respond: (url: string) => Response | Promise<Response> = () => image()) {
  return vi.fn<FetchFn>(async (input) => respond(String(input)));
}

const movie = createMovie({
  id: 603,
  title: "The Matrix",
  originalTitle: "The Matrix",
  year: 1999,
  posterPath: "/matrix.jpg",
});
const show = createTVShow({
  id: 1396,
  title: "Breaking Bad",
  originalTitle: "Breaking Bad",
  year: 2008,
  posterPath: "/bb.jpg",
});
const episode = createEpisode({ show, season: 1, episode: 1, title: "Pilot" });
const artist = createArtist({ id: "artist-id", name: "Artist" });
const mbAlbum = createAlbum({ id: "release-id", title: "Album", artist });

describe("CoverArtDownloader", () => {
  it("downloads a movie poster at the configured size", async () => {
    const fetch = mockFetch();
    const art = new CoverArtDownloader({ fetch, size: "w342" });
    const result = await art.downloadForMovie(movie, tmpdir);
    expect(fetch).toHaveBeenCalledWith(
      "https://image.tmdb.org/t/p/w342/matrix.jpg",
      expect.objectContaining({ redirect: "follow" }),
    );
    expect(result).toBe(path.join(tmpdir, "poster.jpg"));
    expect(await readFile(result!, "utf8")).toBe("IMG");
  });

  it("defaults to w500 and poster.jpg", async () => {
    const fetch = mockFetch();
    await new CoverArtDownloader({ fetch }).downloadForMovie(movie, tmpdir);
    expect(fetch.mock.calls[0]![0]).toBe("https://image.tmdb.org/t/p/w500/matrix.jpg");
  });

  it("returns undefined without a poster path", async () => {
    const fetch = mockFetch();
    const art = new CoverArtDownloader({ fetch });
    const noPoster = { ...movie, posterPath: undefined };
    expect(await art.downloadForMovie(noPoster, tmpdir)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the show poster for episodes", async () => {
    const fetch = mockFetch();
    const result = await new CoverArtDownloader({ fetch, filename: "folder.jpg" })
      .downloadForEpisode(episode, tmpdir);
    expect(fetch.mock.calls[0]![0]).toBe("https://image.tmdb.org/t/p/w500/bb.jpg");
    expect(result).toBe(path.join(tmpdir, "folder.jpg"));
  });

  it("prefers the album's cover art URL", async () => {
    const fetch = mockFetch();
    const album = { ...mbAlbum, coverArtUrl: "https://example.test/cover.jpg" };
    const result = await new CoverArtDownloader({ fetch }).downloadForAlbum(album, tmpdir);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["https://example.test/cover.jpg"]);
    expect(result).toBe(path.join(tmpdir, "cover.jpg"));
  });

  it("falls back to the Cover Art Archive for MusicBrainz releases", async () => {
    const fetch = mockFetch((url) =>
      url.includes("example.test") ? image("image/jpeg", "", 404) : image(),
    );
    const album = { ...mbAlbum, coverArtUrl: "https://example.test/missing.jpg" };
    const result = await new CoverArtDownloader({ fetch, musicFilename: "folder.jpg" })
      .downloadForAlbum(album, tmpdir);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      "https://example.test/missing.jpg",
      "https://coverartarchive.org/release/release-id/front",
    ]);
    expect(result).toBe(path.join(tmpdir, "folder.jpg"));
  });

  it("does not use the Cover Art Archive for local albums", async () => {
    const fetch = mockFetch();
    const local = createAlbum({ id: "local", title: "Album", artist, provider: "local" });
    expect(await new CoverArtDownloader({ fetch }).downloadForAlbum(local, tmpdir)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns undefined for tracks without an album", async () => {
    const fetch = mockFetch();
    const track = createTrack({ id: "t", title: "Song", artist });
    expect(await new CoverArtDownloader({ fetch }).downloadForTrack(track, tmpdir)).toBeUndefined();
  });

  it("adjusts the extension to the content type", async () => {
    const png = await new CoverArtDownloader({ fetch: mockFetch(() => image("image/png")) })
      .downloadForMovie(movie, path.join(tmpdir, "a"));
    expect(png).toBe(path.join(tmpdir, "a", "poster.png"));
    expect(existsSync(png!)).toBe(true);

    const webp = await new CoverArtDownloader({ fetch: mockFetch(() => image("image/webp")) })
      .downloadForMovie(movie, path.join(tmpdir, "b"));
    expect(webp).toBe(path.join(tmpdir, "b", "poster.webp"));

    const unknown = await new CoverArtDownloader({
      fetch: mockFetch(() => image("application/octet-stream")),
      filename: "poster.jpeg",
    }).downloadForMovie(movie, path.join(tmpdir, "c"));
    expect(unknown).toBe(path.join(tmpdir, "c", "poster.jpg"));
  });

  it("keeps existing art unless overwrite is on", async () => {
    const existing = path.join(tmpdir, "poster.jpg");
    await writeFile(existing, "OLD");

    const fetch = mockFetch(() => image("image/jpeg", "NEW"));
    expect(await new CoverArtDownloader({ fetch }).downloadForMovie(movie, tmpdir)).toBe(existing);
    expect(fetch).not.toHaveBeenCalled();
    expect(await readFile(existing, "utf8")).toBe("OLD");

    await new CoverArtDownloader({ fetch, overwrite: true }).downloadForMovie(movie, tmpdir);
    expect(await readFile(existing, "utf8")).toBe("NEW");
  });

  it.each([["image/jpeg", "poster.jpg"], ["image/png", "poster.png"]])(
    "preserves %s art created during the download",
    async (contentType, name) => {
      const existing = path.join(tmpdir, name);
      const fetch = mockFetch(async () => {
        await writeFile(existing, "USER");
        return image(contentType);
      });
      expect(await new CoverArtDownloader({ fetch }).downloadForMovie(movie, tmpdir)).toBe(existing);
      expect(await readFile(existing, "utf8")).toBe("USER");
    },
  );

  it("does not report a directory as existing artwork", async () => {
    await mkdir(path.join(tmpdir, "poster.jpg"));
    expect(await new CoverArtDownloader({ fetch: mockFetch() }).downloadForMovie(movie, tmpdir)).toBeUndefined();
  });

  it("returns undefined on HTTP errors and network failures", async () => {
    const notFound = new CoverArtDownloader({ fetch: mockFetch(() => image("image/jpeg", "", 404)) });
    expect(await notFound.downloadForMovie(movie, tmpdir)).toBeUndefined();

    const failing = new CoverArtDownloader({
      fetch: vi.fn<FetchFn>(async () => {
        throw new TypeError("fetch failed");
      }),
    });
    expect(await failing.downloadForMovie(movie, tmpdir)).toBeUndefined();
    expect(existsSync(path.join(tmpdir, "poster.jpg"))).toBe(false);
  });

  it("dispatches on the metadata kind", async () => {
    const fetch = mockFetch();
    const art = new CoverArtDownloader({ fetch });
    const track = createTrack({ id: "t", title: "Song", artist, album: mbAlbum });
    const items: MatchedMetadata[] = [movie, episode, track];
    for (const [i, item] of items.entries()) {
      await art.downloadForMetadata(item, path.join(tmpdir, String(i)));
    }
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      "https://image.tmdb.org/t/p/w500/matrix.jpg",
      "https://image.tmdb.org/t/p/w500/bb.jpg",
      "https://coverartarchive.org/release/release-id/front",
    ]);
  });
});

describe("CoverArtDownloader.downloadForOperations", () => {
  function op(
    destination: string,
    metadata: MatchedMetadata | undefined,
    status: RenameOperation["status"] = "completed",
  ): RenameOperation {
    return createRenameOperation({
      source: path.join(tmpdir, "src.mkv"),
      destination,
      status,
      mediaFile: {
        path: path.join(tmpdir, "src.mkv"),
        parsedInfo: createParsedInfo({ title: "x" }),
        matchedMetadata: metadata,
      },
    });
  }

  it("downloads into each destination directory, once per directory", async () => {
    const fetch = mockFetch();
    const season = path.join(tmpdir, "Breaking Bad", "Season 1");
    const ops = [
      op(path.join(season, "E01.mkv"), episode),
      op(path.join(season, "E02.mkv"), { ...episode, episode: 2 }),
      op(path.join(tmpdir, "Movies", "The Matrix (1999).mkv"), movie),
      op(path.join(tmpdir, "Skipped.mkv"), movie, "skipped"),
      op(path.join(tmpdir, "NoMeta", "x.mkv"), undefined),
    ];
    const progress: string[] = [];

    const downloaded = await new CoverArtDownloader({ fetch }).downloadForOperations(
      ops,
      (c, t, m) => progress.push(`${c}/${t} ${m}`),
    );

    // The second episode finds the poster already there (overwrite is off).
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(downloaded).toEqual([
      path.join(season, "poster.jpg"),
      path.join(season, "poster.jpg"),
      path.join(tmpdir, "Movies", "poster.jpg"),
    ]);
    expect(progress).toEqual([
      "1/4 Downloading art: E01.mkv",
      "2/4 Downloading art: E02.mkv",
      "3/4 Downloading art: The Matrix (1999).mkv",
      "4/4 Downloading art: x.mkv",
    ]);
  });

  /** A track of one album in `folder`; the cover comes from the Cover Art Archive. */
  function trackOp(folder: string, n: number, albumId = folder): RenameOperation {
    const album = createAlbum({ id: albumId, title: albumId, artist });
    return op(
      path.join(tmpdir, folder, `${n}.mp3`),
      createTrack({ id: `${folder}-${n}`, title: `Track ${n}`, artist, album }),
    );
  }

  function movieOp(name: string, posterPath: string, folder = name): RenameOperation {
    return op(path.join(tmpdir, folder, `${name}.mkv`), { ...movie, posterPath });
  }

  const range = (n: number) => Array.from({ length: n }, (_, i) => i);

  it("asks once per folder when the image is missing", async () => {
    const fetch = mockFetch(() => image("text/html", "", 404));
    const ops = range(5).flatMap((a) => range(12).map((t) => trackOp(`album-${a}`, t)));

    expect(await new CoverArtDownloader({ fetch }).downloadForOperations(ops)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("reads error pages, so their connections can be used again", async () => {
    const pages: Response[] = [];
    const fetch = mockFetch(() => {
      const page = image("text/html", "Not Found", 404);
      pages.push(page);
      return page;
    });
    const ops = range(5).map((i) => movieOp(`m${i}`, `/${i}.jpg`));

    expect(await new CoverArtDownloader({ fetch }).downloadForOperations(ops)).toEqual([]);
    expect(pages.map((page) => page.bodyUsed)).toEqual(range(5).map(() => true));
  });

  it("asks once per folder when the image is saved under another extension", async () => {
    const fetch = mockFetch(() => image("image/png"));
    const ops = range(12).map((t) => trackOp("album", t));

    const downloaded = await new CoverArtDownloader({ fetch }).downloadForOperations(ops);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(downloaded).toEqual(ops.map(() => path.join(tmpdir, "album", "cover.png")));
  });

  it("replaces an existing image once per folder, not once per file", async () => {
    const fetch = mockFetch();
    await mkdir(path.join(tmpdir, "Show"));
    await writeFile(path.join(tmpdir, "Show", "poster.jpg"), "OLD");
    const ops = range(20).map((e) => op(path.join(tmpdir, "Show", `${e}.mkv`), episode));

    const downloaded = await new CoverArtDownloader({ fetch, overwrite: true })
      .downloadForOperations(ops);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(downloaded).toHaveLength(20);
    expect(await readFile(path.join(tmpdir, "Show", "poster.jpg"), "utf8")).toBe("IMG");
  });

  it.each([
    { overwrite: false, wins: "/a.jpg", requests: 1 },
    { overwrite: true, wins: "/a.jpg", requests: 2 },
  ])(
    "keeps the same image as one-by-one downloads in a shared folder (overwrite $overwrite)",
    async ({ overwrite, wins, requests }) => {
      const fetch = mockFetch(async (url) => {
        // The image that must win is the slowest.
        if (url.endsWith(wins)) await new Promise((resolve) => setTimeout(resolve, 20));
        return image("image/jpeg", url.slice(url.lastIndexOf("/")));
      });
      const ops = ["/a.jpg", "/b.jpg", "/a.jpg"].map((p, i) => movieOp(`m${i}`, p, "Movies"));

      const downloaded = await new CoverArtDownloader({ fetch, overwrite })
        .downloadForOperations(ops);

      const poster = path.join(tmpdir, "Movies", "poster.jpg");
      expect(downloaded).toEqual([poster, poster, poster]);
      expect(await readFile(poster, "utf8")).toBe(wins);
      expect(fetch).toHaveBeenCalledTimes(requests);
    },
  );

  it("counts an image another file brought as found, after its own was missing", async () => {
    const fetch = mockFetch((url) =>
      url.endsWith("/a.jpg") ? image("text/html", "", 404) : image(),
    );
    const ops = ["/a.jpg", "/b.jpg", "/a.jpg"].map((p, i) => movieOp(`m${i}`, p, "Movies"));

    const poster = path.join(tmpdir, "Movies", "poster.jpg");
    expect(await new CoverArtDownloader({ fetch }).downloadForOperations(ops))
      .toEqual([poster, poster]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("tries images lost to a short drop again, after the others", async () => {
    const urls: string[] = [];
    const fetch = mockFetch((url) => {
      urls.push(url.slice(url.lastIndexOf("/")));
      if (urls.length <= 2) throw new TypeError("fetch failed");
      return image();
    });
    const ops = range(4).map((i) => movieOp(`m${i}`, `/${i}.jpg`));
    const progress: number[] = [];

    const downloaded = await new CoverArtDownloader({ fetch, retryDelayMs: 1 })
      .downloadForOperations(ops, (current) => progress.push(current));

    expect(urls).toEqual(["/0.jpg", "/1.jpg", "/2.jpg", "/3.jpg", "/0.jpg", "/1.jpg"]);
    expect(downloaded).toEqual(range(4).map((i) => path.join(tmpdir, `m${i}`, "poster.jpg")));
    expect(progress).toEqual([1, 2, 3, 4]);
  });

  it.each([
    ["the connection stays down", () => Promise.reject(new TypeError("fetch failed"))],
    ["the host stays busy", () => image("text/html", "", 503)],
  ])("gives up after two requests per folder when %s", async (_name, respond) => {
    const fetch = mockFetch(respond);
    const ops = range(3).flatMap((a) => range(12).map((t) => trackOp(`album-${a}`, t)));

    expect(
      await new CoverArtDownloader({ fetch, retryDelayMs: 1 }).downloadForOperations(ops),
    ).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("does not let a second try replace the image of a later file", async () => {
    let dropped = false;
    const fetch = mockFetch((url) => {
      if (url.endsWith("/a.jpg") && !dropped) {
        dropped = true;
        throw new TypeError("fetch failed");
      }
      return image("image/jpeg", url.slice(url.lastIndexOf("/")));
    });
    const ops = ["/a.jpg", "/b.jpg"].map((p, i) => movieOp(`m${i}`, p, "Movies"));

    const poster = path.join(tmpdir, "Movies", "poster.jpg");
    expect(
      await new CoverArtDownloader({ fetch, overwrite: true, retryDelayMs: 1 })
        .downloadForOperations(ops),
    ).toEqual([poster]);
    expect(await readFile(poster, "utf8")).toBe("/b.jpg");
  });

  it("waits for a host that never answers once per folder", async () => {
    const fetch = vi.fn<FetchFn>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const ops = range(12).map((t) => trackOp("album", t));

    expect(await new CoverArtDownloader({ fetch, timeoutMs: 10 }).downloadForOperations(ops))
      .toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("downloads a few folders at once, fewer from the Cover Art Archive", async () => {
    const mostAtOnce = async (ops: RenameOperation[]): Promise<number> => {
      let active = 0;
      let most = 0;
      const fetch = mockFetch(async () => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        return image();
      });
      const downloaded = await new CoverArtDownloader({ fetch }).downloadForOperations(ops);
      expect(downloaded).toEqual(
        ops.map((o) =>
          path.join(
            path.dirname(o.destination),
            o.mediaFile.matchedMetadata!.kind === "track" ? "cover.jpg" : "poster.jpg",
          ),
        ),
      );
      return most;
    };

    expect(await mostAtOnce(range(30).map((i) => movieOp(`m${i}`, `/${i}.jpg`)))).toBe(6);
    expect(await mostAtOnce(range(30).map((i) => trackOp(`album-${i}`, 1)))).toBe(3);
  });

  it("reports a file only when every file before it is done", async () => {
    const release = new Map<string, () => void>();
    const fetch = mockFetch(async (url) => {
      await new Promise<void>((resolve) => release.set(url.slice(url.lastIndexOf("/")), resolve));
      return image();
    });
    const progress: string[] = [];
    const ops = range(3).map((i) => movieOp(`m${i}`, `/${i}.jpg`));
    const running = new CoverArtDownloader({ fetch }).downloadForOperations(ops, (c, t, m) =>
      progress.push(`${c}/${t} ${m}`),
    );
    const first = "1/3 Downloading art: m0.mkv";
    expect(progress).toEqual([first]);

    await vi.waitFor(() => expect(release.size).toBe(3));
    release.get("/2.jpg")!();
    release.get("/1.jpg")!();
    await vi.waitFor(() => {
      expect(existsSync(path.join(tmpdir, "m1", "poster.jpg"))).toBe(true);
      expect(existsSync(path.join(tmpdir, "m2", "poster.jpg"))).toBe(true);
    });
    expect(progress).toEqual([first]);

    release.get("/0.jpg")!();
    await running;
    expect(progress).toEqual([
      first,
      "2/3 Downloading art: m1.mkv",
      "3/3 Downloading art: m2.mkv",
    ]);
  });
});
