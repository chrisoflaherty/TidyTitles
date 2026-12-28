/** Planning music from complete tags without waiting for MusicBrainz (`deferTagChecks`, `checkTags`). */

import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../src/errors";
import { PlanCorrector } from "../src/matchCorrection";
import { createTrack, type Album, type ParsedMusicInfo, type Track } from "../src/models";
import { NullMusicProvider, RenameService, type PlannedOperation } from "../src/renameService";
import type { MusicProvider } from "../src/providers/base";
import { automaticBlocker } from "../src/watchBatch";
import { FakeMusicParser, FakeMusicProvider, bohemian, completeTags, touch } from "./fakes";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-tagchecks-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const opera = bohemian.album!;
const onOpera = (title: string) => createTrack({ ...bohemian, id: `rec-${title}`, title });

/** Tags in every state: on the album, found only alone, not found, failing, odd characters, incomplete. */
const TAGS: Record<string, Partial<ParsedMusicInfo>> = {
  "a.mp3": completeTags,
  "b.mp3": { ...completeTags, title: "Love of My Life", trackNumber: 9 },
  "c.mp3": { ...completeTags, title: "Bonus", trackNumber: 13 },
  "d.mp3": { ...completeTags, title: "Nowhere", trackNumber: 14 },
  "e.mp3": { ...completeTags, title: "Broken", album: "Other", trackNumber: 1 },
  "f.mp3": { ...completeTags, title: 'What? (A "B" + C) && \\ AC/DC: [*]~', album: "Odd", trackNumber: 2 },
  "g.mp3": { ...completeTags, title: "No Year", year: undefined, trackNumber: 3 },
};

/** Records every request, in order. */
class RecordingProvider extends FakeMusicProvider {
  log: string[] = [];
  constructor() {
    super({ Bonus: [onOpera("Bonus")], Broken: new ProviderError("503"), "No Year": [onOpera("No Year (live)")] });
  }
  override async searchRecording(title: string, artist?: string, album?: string): Promise<Track[]> {
    this.log.push(`recording ${title}`);
    return super.searchRecording(title, artist, album);
  }
  override async searchRelease(album?: string): Promise<Album[]> {
    this.log.push(`release ${album}`);
    return album === opera.title ? [opera] : [];
  }
  async getReleaseTracks(id: string): Promise<Track[]> {
    this.log.push(`tracks ${id}`);
    return [bohemian, onOpera("Love of My Life")];
  }
}

const service = (musicProvider: MusicProvider | undefined) =>
  new RenameService({ musicProvider, musicParser: new FakeMusicParser(TAGS) });
const statuses = (ops: PlannedOperation[]) => ops.map((op) => op.mediaFile.matchedMetadata?.verificationStatus);

describe("deferred tag checks", () => {
  it("plans the same names without asking about complete tags, then checks with the same requests and results", async () => {
    const files = await Promise.all(Object.keys(TAGS).map((name) => touch(dir, name)));
    const today = new RecordingProvider();
    const expected = await service(today).processFiles(files);
    expect(statuses(expected)).toEqual(["verified", "verified", "verified", "unverified", "unverified", "unverified", "from_provider"]);

    const music = new RecordingProvider();
    const svc = service(music);
    const ops = await svc.processFiles(files, { deferTagChecks: true });
    expect(music.log).toEqual(["recording No Year"]);
    expect(ops.map((op) => [op.destination, op.status])).toEqual(expected.map((op) => [op.destination, op.status]));
    expect(statuses(ops)).toEqual([...Array<string>(6).fill("checking"), "from_provider"]);

    const checked: string[] = [];
    await svc.checkTags(ops.map((op) => op.mediaFile), { onChecked: (file) => checked.push(path.basename(file.path)) });
    expect(ops).toEqual(expected);
    expect([...music.log].sort()).toEqual([...today.log].sort());
    expect(checked.sort()).toEqual(["a.mp3", "b.mp3", "c.mp3", "d.mp3", "e.mp3", "f.mp3"]);
  });

  it("does not defer when there is no music service to ask", async () => {
    const file = await touch(dir, "a.mp3");
    for (const provider of [undefined, new NullMusicProvider()]) {
      expect(statuses(await service(provider).processFiles([file], { deferTagChecks: true }))).toEqual(["unverified"]);
    }
  });

  it("never lets a file whose tags are still being checked be renamed automatically", async () => {
    const [op] = await service(new RecordingProvider()).processFiles([await touch(dir, "a.mp3")], { deferTagChecks: true });
    expect(op!.status).toBe("pending");
    expect(automaticBlocker(op!)).toBe("not_renamable");
  });

  it("only waits for the active request when cancelling a large library", async () => {
    const music = new RecordingProvider();
    const svc = service(music);
    const [op] = await svc.processFiles([await touch(dir, "a.mp3")], { deferTagChecks: true });
    const files = Array.from({ length: 1000 }, (_, i) => ({
      ...op!.mediaFile,
      matchedMetadata: { ...op!.mediaFile.matchedMetadata! },
      parsedMusicInfo: { ...op!.mediaFile.parsedMusicInfo!, album: `Album ${i}` },
    }));
    music.searchRecording = vi.fn(() => new Promise<Track[]>(() => {}));
    const stop = new AbortController();
    const checking = svc.checkTags(files, { signal: stop.signal });
    const listeners = getEventListeners(stop.signal, "abort").length;
    stop.abort(new Error("cancelled"));
    await expect(checking).rejects.toThrow("cancelled");
    expect(music.searchRecording).toHaveBeenCalledTimes(1);
    expect(listeners).toBe(1);
  });

  it("restores the finished check when a concurrent match correction rolls back", async () => {
    const music = new RecordingProvider();
    const svc = service(music);
    const ops = await svc.processFiles([await touch(dir, "a.mp3")], { deferTagChecks: true });
    let finish!: (tracks: Track[]) => void;
    music.searchRecording = () => new Promise((resolve) => { finish = resolve; });
    const checking = svc.checkTags(ops.map((op) => op.mediaFile));
    const corrector = new PlanCorrector(svc, ops);
    vi.spyOn(corrector, "replan").mockImplementationOnce(async () => {
      finish([bohemian]);
      await checking;
      throw new Error("replan failed");
    });
    await expect(corrector.clearMatch(0)).rejects.toThrow("replan failed");
    expect(statuses(ops)).toEqual(["verified"]);
  });

  it("keeps a match changed during the check, and stops asking after an abort", async () => {
    const files = await Promise.all(["a.mp3", "e.mp3", "f.mp3"].map((name) => touch(dir, name)));
    const music = new RecordingProvider();
    const abort = new AbortController();
    const svc = service(music);
    const ops = await svc.processFiles(files, { deferTagChecks: true });
    const chosen = { ...bohemian, verificationStatus: "manual_selection" as const };
    music.searchRecording = async (title) => {
      music.log.push(title);
      ops[0]!.mediaFile.matchedMetadata = chosen;
      if (music.log.length === 2) abort.abort(new Error("stop"));
      return [bohemian];
    };
    await expect(svc.checkTags(ops.map((op) => op.mediaFile), { signal: abort.signal })).rejects.toThrow("stop");
    await new Promise((resolve) => setImmediate(resolve));
    expect(music.log).toHaveLength(2);
    expect(ops[0]!.mediaFile.matchedMetadata).toBe(chosen);
    expect(statuses(ops)).toEqual(["manual_selection", "checking", "checking"]);
  });
});
