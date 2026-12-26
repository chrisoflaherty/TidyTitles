/** Music tags are checked on MusicBrainz in the background, after the plan is shown. */

import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArtist, createParsedMusicInfo, createTrack, type Track } from "@tidytitles/core";
import { AppController, toEditableSettings } from "../../src/main/controller";
import { createFakeSessionOverrides, FakeMusicProvider } from "../../src/e2e/fakes";
import { EVENTS, type AppState } from "../../src/shared/ipc";
import { createHarness, type Harness } from "./helpers";

let h: Harness;
let controller: AppController;
let states: AppState[];
/** Searches waiting for an answer, by title. */
let searches: Map<string, (tracks: Track[]) => void>;
let asked: string[];

const found = (title: string) => [createTrack({ id: "rec", title, artist: createArtist({ id: "a", name: "Band" }) })];
const statuses = (state = controller.getState()) =>
  state.operations?.map((op) => op.mediaFile.matchedMetadata?.verificationStatus);
async function answer(title: string, tracks: Track[]): Promise<void> {
  await vi.waitFor(() => expect(searches.has(title)).toBe(true));
  searches.get(title)!(tracks);
  searches.delete(title);
}

beforeEach(async () => {
  h = await createHarness();
  searches = new Map();
  asked = [];
  states = [];
  const overrides = createFakeSessionOverrides();
  const musicProvider = new FakeMusicProvider();
  musicProvider.searchRecording = (title) => {
    asked.push(title);
    return new Promise((resolve) => searches.set(title, resolve));
  };
  controller = new AppController({
    config: h.config,
    emit: (channel, payload) => {
      if (channel === EVENTS.state) states.push(structuredClone(payload) as AppState);
    },
    sessionOverrides: {
      ...overrides,
      providers: { ...overrides.providers, musicProvider },
      musicParser: {
        canRead: () => true,
        parse: async (file) => {
          const title = path.basename(file, ".mp3");
          return createParsedMusicInfo({ rawFilename: `${title}.mp3`, source: "tags", title, artist: "Band", album: `Album ${title}`, year: 2001, trackNumber: 1 });
        },
      },
    },
  });
  await controller.init();
  for (const name of ["One.mp3", "Two.mp3", "Three.mp3"]) await h.touch(name);
  await controller.addPaths([h.media]);
});
afterEach(async () => {
  controller.clearFiles();
  await h.cleanup();
});

describe("AppController: background tag checks", () => {
  it("goes on after settings that keep the matches are saved", async () => {
    await controller.fetch();
    await answer("One", found("One"));
    await vi.waitFor(() => expect(searches.has("Three")).toBe(true));
    const edited = toEditableSettings(controller.currentSettings);
    edited.templates.music = "{title}";
    expect(await controller.saveSettings(edited)).toEqual({ ok: true });
    await vi.waitFor(() => expect(asked.filter((t) => t === "Three")).toHaveLength(2));
    await answer("Three", found("Three"));
    await answer("Two", found("Two"));
    await vi.waitFor(() => expect(statuses()).toEqual(["verified", "verified", "verified"]));
  });

  it("shows a usable plan before any answer, then fills in the results", async () => {
    expect(await controller.fetch()).toMatchObject({ kind: "done", summary: { pending: 3 } });
    expect(controller.isBusy).toBe(false);
    expect(statuses()).toEqual(["checking", "checking", "checking"]);
    expect(asked).toEqual(["One"]); // one at a time

    await answer("One", found("One"));
    await answer("Three", []);
    await answer("Two", found("Two"));
    await vi.waitFor(() => expect(statuses(states.at(-1))).toEqual(["verified", "unverified", "verified"]));
    expect(controller.getState().plan).toBe("planned");
  });

  it("renames without waiting, and the checks finish afterward", async () => {
    await controller.fetch();
    expect(await controller.rename()).toMatchObject({ kind: "done", summary: { completed: 3 }, historySaved: 3 });
    expect(existsSync(path.join(h.media, "Band/Album One (2001)/01 - One.mp3"))).toBe(true);
    await answer("One", found("One"));
    await answer("Three", found("Three"));
    await answer("Two", []);
    await vi.waitFor(() => expect(statuses(states.at(-1))).toEqual(["verified", "verified", "unverified"]));
    expect(states.at(-1)!.operations!.every((op) => op.status === "completed")).toBe(true);
  });

  it("stops asking, and changes nothing, once the plan is dropped", async () => {
    await controller.fetch();
    controller.setOptions({ mediaType: "music" });
    const pushed = states.length;
    await answer("One", found("One"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual(["One"]);
    expect(states).toHaveLength(pushed);

    // A new fetch checks them again.
    await controller.fetch();
    await answer("One", found("One"));
    await answer("Three", found("Three"));
    await answer("Two", found("Two"));
    await vi.waitFor(() => expect(statuses(states.at(-1))).toEqual(["verified", "verified", "verified"]));
  });

  it("goes on with the files left when one is removed", async () => {
    await controller.fetch();
    await controller.removeFiles([controller.getState().files.find((f) => f.name === "Two.mp3")!.id]);
    expect(controller.getState().plan).toBe("planned");
    await answer("One", found("One"));
    await answer("Three", found("Three"));
    await vi.waitFor(() => expect(statuses(states.at(-1))).toEqual(["verified", "verified"]));
    expect(asked).not.toContain("Two");
  });

  it("keeps a cleared match cleared", async () => {
    await controller.fetch();
    await controller.clearMatch(controller.getState().files[0]!.id);
    await answer("One", found("One"));
    await answer("Three", found("Three"));
    await answer("Two", found("Two"));
    await vi.waitFor(() => expect(statuses(states.at(-1))).toEqual([undefined, "verified", "verified"]));
    expect(states.at(-1)!.operations![0]!.skipReason).toBe("match_cleared");
  });
});
