/** AppController: changing the transfer mode while a slow disk still answers for an earlier one. */

import { readdir } from "node:fs/promises";
import path from "node:path";
import type * as Core from "@tidytitles/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

/** Each hard link check waits for its `answer`, which says whether the files are on another volume. */
const checks = vi.hoisted(() => [] as { answer: (crossing: boolean) => void; signal: AbortSignal }[]);
vi.mock("@tidytitles/core", async (importOriginal) => {
  const core = await importOriginal<typeof Core>();
  const applyTransferChecks: typeof core.applyTransferChecks = async (operations, mode, options = {}) => {
    if (mode !== "hardlink") return core.applyTransferChecks(operations, mode, options);
    const signal = options.signal!;
    const crossing = await new Promise<boolean>((answer, reject) => {
      checks.push({ answer, signal });
      signal.addEventListener("abort", () => reject(signal.reason as Error));
    });
    for (const op of operations) if (crossing) Object.assign(op, { status: "skipped", skipReason: "cross_device_link" });
    return operations;
  };
  return { ...core, applyTransferChecks };
});

let h: Harness;
beforeEach(async () => {
  checks.length = 0;
  h = await createHarness(KEYS_TOML);
  await h.touch("Inception.2010.mkv");
  await h.controller.addPaths([h.media]);
  await h.controller.fetch();
});
afterEach(() => h.cleanup());

const state = () => h.controller.getState();
const status = () => state().operations?.[0]?.status;

describe("AppController: changing the transfer mode", () => {
  it("refuses everything that uses the plan until it is checked", async () => {
    const change = h.controller.setOptions({ transferMode: "hardlink" });
    expect(state()).toMatchObject({ busy: "checking", options: { transferMode: "hardlink" } });
    const id = state().files[0]!.id;
    expect(await h.controller.rename()).toEqual({ kind: "busy" });
    expect(await h.controller.fetch()).toEqual({ kind: "busy" });
    expect(await h.controller.clearMatch(id)).toEqual({ kind: "unavailable" });
    h.controller.removeFiles([id]);
    h.controller.clearFiles();
    expect(state().files).toHaveLength(1);

    checks[0]!.answer(true);
    await change;
    expect(state().busy).toBeNull();
    expect(status()).toBe("skipped");
    expect(await h.controller.rename()).toEqual({ kind: "nothing" });
    expect(await readdir(h.media)).toEqual(["Inception.2010.mkv"]);
  });

  it("lets another mode replace a check that gets no answer", async () => {
    const first = h.controller.setOptions({ transferMode: "hardlink" });
    await h.controller.setOptions({ transferMode: "copy" });
    expect(checks[0]!.signal.aborted).toBe(true);
    expect(state()).toMatchObject({ busy: null, options: { transferMode: "copy" } });
    checks[0]!.answer(true);
    await first;
    expect(status()).toBe("pending");
    expect(await h.controller.rename()).toMatchObject({ kind: "done", transferMode: "copy" });
    expect((await readdir(h.media)).sort()).toEqual(["Inception (2010).mkv", "Inception.2010.mkv"]);
  });

  it("stays busy until the latest of several quick changes is checked", async () => {
    const changes = [
      h.controller.setOptions({ transferMode: "hardlink" }),
      h.controller.setOptions({ transferMode: "move" }),
      h.controller.setOptions({ transferMode: "hardlink" }),
    ];
    await Promise.all(changes.slice(0, 2));
    expect(state()).toMatchObject({ busy: "checking", options: { transferMode: "hardlink" } });
    // Another option leaves the check alone.
    await h.controller.setOptions({ recursive: true });
    expect(state().busy).toBe("checking");
    expect(await h.controller.rename()).toEqual({ kind: "busy" });
    checks[1]!.answer(false);
    await changes[2];
    expect(await h.controller.rename()).toMatchObject({ kind: "done", transferMode: "hardlink" });
  });

  it("drops the check with the plan", async () => {
    const change = h.controller.setOptions({ transferMode: "hardlink" });
    await h.controller.setOptions({ mediaType: "movie" });
    await change;
    expect(checks[0]!.signal.aborted).toBe(true);
    expect(state()).toMatchObject({ busy: null, plan: "none", operations: null, options: { transferMode: "hardlink" } });
    expect(path.basename(state().files[0]!.path)).toBe("Inception.2010.mkv");
  });
});
