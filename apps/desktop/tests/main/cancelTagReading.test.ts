/** Canceling a fetch in its first phase, while music tags are read. */

import path from "node:path";
import { createParsedMusicInfo } from "@tidytitles/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeSessionOverrides } from "../../src/e2e/fakes";
import { AppController } from "../../src/main/controller";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

describe("AppController: cancel during tag reading", () => {
  it("cancels while music tags are read, and late reads change nothing", async () => {
    h = await createHarness(KEYS_TOML);
    for (let i = 0; i < 12; i++) await h.touch(`${i}.mp3`);
    const waiting: Array<() => void> = [];
    let held = true;
    const parse = vi.fn(async (filePath: string) => {
      if (held) await new Promise<void>((resolve) => waiting.push(resolve));
      return createParsedMusicInfo({ rawFilename: path.basename(filePath), source: "tags", title: "T" });
    });
    const controller = new AppController({
      config: h.config,
      emit: (channel, payload) => h.events.push({ channel, payload }),
      sessionOverrides: { ...createFakeSessionOverrides(), musicParser: { canRead: () => true, parse } },
    });
    await controller.init();
    await controller.addPaths([h.media]);
    const before = controller.getState();
    const fetching = controller.fetch();
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(8));

    controller.cancelFetch();
    expect((await fetching).kind).toBe("canceled");
    const canceled = controller.getState();
    expect(canceled).toEqual({ ...before, fetchId: before.fetchId + 1, status: { ...canceled.status, text: "Fetch canceled" } });

    // The next fetch runs while the old reads are still open, and they change nothing in it.
    held = false;
    expect((await controller.fetch()).kind).toBe("done");
    const planned = controller.getState();
    expect(planned.operations).toHaveLength(12);
    const events = h.events.length;
    waiting.forEach((resolve) => resolve());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.events).toHaveLength(events);
    expect(controller.getState()).toEqual(planned);
    expect(parse).toHaveBeenCalledTimes(8 + 12);
  });
});
