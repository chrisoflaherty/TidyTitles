/** Cover art that downloads after a rename is done. */

import { existsSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RenameSession, createMovie } from "@tidytitles/core";
import { MOVIES } from "../../src/e2e/fakes";
import { EVENTS, type AppState } from "../../src/shared/ipc";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

let h: Harness;
afterEach(async () => {
  vi.restoreAllMocks();
  globalThis.__tidytitlesE2eHoldCovers = undefined;
  await h?.cleanup();
});

const lastState = (harness: Harness): AppState =>
  harness.events.filter((e) => e.channel === EVENTS.state).at(-1)!.payload as AppState;

describe("AppController: cover art after a rename", () => {
  async function planned(harness: Harness) {
    await harness.touch("Inception.2010.720p.mkv");
    await harness.touch("Queen - Bohemian Rhapsody.mp3");
    harness.controller.setOptions({ recursive: true });
    await harness.controller.addPaths([harness.media]);
    await harness.controller.fetch();
  }

  const coversDone = () => vi.waitFor(() => expect(h.controller.isDownloadingCoverArt).toBe(false));
  const poster = () => existsSync(path.join(h.media, "poster.jpg"));

  /** Keep covers from arriving; returns what lets them. */
  function hold(): () => void {
    let release!: () => void;
    globalThis.__tidytitlesE2eHoldCovers = new Promise((resolve) => (release = resolve));
    return release;
  }

  /** Rename with cover art on, with no cover arriving before `release`. */
  async function renameWithHeldCovers(): Promise<() => void> {
    const release = hold();
    h = await createHarness(KEYS_TOML);
    await planned(h);
    h.controller.setOptions({ coverArt: true });
    expect(await h.controller.rename()).toMatchObject({ kind: "done", coverArtAttempted: true });
    return release;
  }

  it("finishes a rename before its cover art, then reports the count", async () => {
    const release = await renameWithHeldCovers();
    expect(h.controller.isBusy).toBe(false);
    expect(lastState(h)).toMatchObject({
      busy: null,
      coverArt: { downloading: true },
      status: { text: "Renamed 2 files; downloading cover art…", tone: "success" },
    });
    expect(poster()).toBe(false);
    release();
    await coversDone();
    expect(poster()).toBe(true);
    expect(lastState(h)).toMatchObject({
      coverArt: { downloading: false, downloaded: 1 },
      status: { text: "Renamed 2 files; cover art downloaded for 1 file", tone: "success" },
    });
  });

  it("keeps a newer status message when the cover art is done", async () => {
    const release = await renameWithHeldCovers();
    h.controller.clearFiles();
    release();
    await coversDone();
    expect(lastState(h)).toMatchObject({ files: [], coverArt: { downloaded: 1 }, status: { text: "File list cleared" } });
  });

  it("stops a rename's cover art before undoing it, without waiting for the host", async () => {
    await renameWithHeldCovers();
    expect(await h.controller.undo()).toMatchObject({ kind: "done", undone: 2, failed: 0 });
    expect(h.controller.isDownloadingCoverArt).toBe(false);
    expect(poster()).toBe(false);
    expect(h.controller.getState().status.text).toBe("Undid 2 renames");
  });

  it("lets a cover that is being written finish before undo moves files", async () => {
    let written!: () => void;
    const download = vi.spyOn(RenameSession.prototype, "downloadCoverArt");
    download.mockReturnValue(new Promise((resolve) => (written = () => resolve([]))));
    await renameWithHeldCovers();
    const undoing = h.controller.undo();
    await vi.waitFor(() => expect(download.mock.calls[0]![2]!.signal.aborted).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(existsSync(path.join(h.media, "Inception (2010).mkv"))).toBe(true);
    written();
    expect(await undoing).toMatchObject({ kind: "done", undone: 2 });
    expect(existsSync(path.join(h.media, "Inception (2010).mkv"))).toBe(false);
  });

  describe("when files change before a cover arrives", () => {
    const POSTER_MOVIE = createMovie({ id: 1, title: "Poster", originalTitle: "Poster", year: 2012, releaseDate: "2012-01-01" });

    async function renameOne(name: string, coverArt: boolean) {
      h.controller.clearFiles();
      await h.controller.addPaths([path.join(h.media, name)]);
      await h.controller.fetch();
      h.controller.setOptions({ coverArt });
      expect(await h.controller.rename()).toMatchObject({ kind: "done", summary: { completed: 1 } });
    }

    async function setup(movieTemplate: string) {
      h = await createHarness(`${KEYS_TOML}[templates]\nmovie = "${movieTemplate}"\n[cover_art]\noverwrite = true\n`);
      MOVIES.poster = [POSTER_MOVIE];
      await h.touch("Inception.2010.mkv");
      await h.touch("poster.mkv");
      await writeFile(path.join(h.media, "poster.jpg"), "MINE");
      return hold();
    }

    afterEach(() => {
      delete MOVIES.poster;
    });

    const mine = () => readFile(path.join(h.media, "poster.jpg"), "utf8");

    it.each(["moved away", "deleted"])("does not create the folder again when it was %s", async (how) => {
      const release = await setup("{title} ({year})/{title} ({year})");
      await renameOne("Inception.2010.mkv", true);
      const folder = path.join(h.media, "Inception (2010)");
      const elsewhere = path.join(h.dir, "elsewhere");
      if (how === "deleted") await rm(folder, { recursive: true });
      else await rename(folder, elsewhere);
      release();
      await coversDone();
      expect(existsSync(folder)).toBe(false);
      if (how !== "deleted") expect(await readdir(elsewhere)).toEqual(["Inception (2010).mkv"]);
      expect(h.controller.getState().coverArt).toEqual({ downloading: false, downloaded: 0 });
    });

    it("writes no cover into a folder the renamed file has left", async () => {
      const release = await setup("{title} ({year})/{title} ({year})");
      await renameOne("Inception.2010.mkv", true);
      const folder = path.join(h.media, "Inception (2010)");
      await rename(path.join(folder, "Inception (2010).mkv"), path.join(h.dir, "Inception.mkv"));
      release();
      await coversDone();
      expect(await readdir(folder)).toEqual([]);
    });

    it("keeps the image that undo restores under the cover's name", async () => {
      const release = await setup("{title} ({year})");
      MOVIES.poster = [{ ...POSTER_MOVIE, posterPath: "/poster.jpg" }];
      await renameOne("poster.mkv", true);
      expect(poster()).toBe(false);
      expect(await h.controller.undo()).toMatchObject({ undone: 1, failed: 0 });
      release();
      await coversDone();
      expect(await mine()).toBe("MINE");
    });

    it("goes on with newer cover art while an older rename is undone, but not over its files", async () => {
      const release = await setup("{title} ({year})");
      await renameOne("poster.mkv", false);
      const { timestamp } = h.controller.getState().lastRename!;
      await h.touch("sub/The.Matrix.Reloaded.2003.mkv");
      MOVIES["the matrix reloaded"] = [{ ...POSTER_MOVIE, id: 2, title: "The Matrix Reloaded", year: 2003, posterPath: "/2.jpg" }];
      await renameOne("Inception.2010.mkv", true);
      await renameOne("sub/The.Matrix.Reloaded.2003.mkv", true);
      expect(await h.controller.undoEntry(timestamp)).toMatchObject({ undone: 1, failed: 0 });
      expect(h.controller.isDownloadingCoverArt).toBe(true);
      release();
      await coversDone();
      delete MOVIES["the matrix reloaded"];
      expect(await mine()).toBe("MINE");
      expect(existsSync(path.join(h.media, "sub", "poster.jpg"))).toBe(true);
    });

    it("does not write a cover over a file that a later rename puts there", async () => {
      const release = await setup("{title}");
      await rename(path.join(h.media, "poster.mkv"), path.join(h.media, "Movie.2012.mkv"));
      await rename(path.join(h.media, "poster.jpg"), path.join(h.media, "Movie.2012.jpg"));
      MOVIES.movie = [{ ...POSTER_MOVIE, title: "poster" }];
      await renameOne("Inception.2010.mkv", true);
      await renameOne("Movie.2012.mkv", false);
      delete MOVIES.movie;
      expect(await mine()).toBe("MINE");
      release();
      await coversDone();
      expect(await mine()).toBe("MINE");
    });
  });

  it("never downloads the cover art of two renames at the same time", async () => {
    const download = vi.spyOn(RenameSession.prototype, "downloadCoverArt");
    const release = await renameWithHeldCovers();
    await h.touch("The.Matrix.1999.mkv");
    await h.controller.addPaths([h.media]);
    const fetching = h.controller.fetch();
    const { id } = await h.next(EVENTS.selectionRequest);
    h.controller.answerSelection(id, 0);
    await fetching;
    expect(await h.controller.rename()).toMatchObject({ kind: "done", coverArtAttempted: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(download).toHaveBeenCalledTimes(1);
    release();
    await coversDone();
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("holds automatic watch batches while cover art downloads", async () => {
    await renameWithHeldCovers();
    expect(await h.controller.runWatchBatch([])).toBeNull();
    expect(h.controller.isBusy).toBe(false);
    await h.controller.stopCoverArt();
  });

  it("stops at once when the cover host never answers, and downloads again after a later rename", async () => {
    await renameWithHeldCovers();
    await h.controller.stopCoverArt();
    expect(h.controller.isDownloadingCoverArt).toBe(false);
    expect((await readdir(h.media, { recursive: true })).filter((f) => /\.(jpg|tmp)$/.test(f))).toEqual([]);

    globalThis.__tidytitlesE2eHoldCovers = undefined;
    await h.controller.undo();
    await h.controller.fetch();
    await h.controller.rename();
    await coversDone();
    expect(poster()).toBe(true);
  });
});
