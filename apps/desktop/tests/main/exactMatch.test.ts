/** AppController: `[metadata] pick_exact_match` (fewer questions about movies). */

import { afterEach, describe, expect, it } from "vitest";
import { toEditableSettings } from "../../src/main/controller";
import { EVENTS } from "../../src/shared/ipc";
import { KEYS_TOML, createHarness, type Harness } from "./helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const questions = () => h.events.filter((e) => e.channel === EVENTS.selectionRequest).length;

describe("AppController: exact movie matches", () => {
  it("asks until the setting is saved, then matches without a question; Change Match can correct it", async () => {
    h = await createHarness(KEYS_TOML);
    await h.touch("The.Matrix.1999.mkv");
    await h.controller.addPaths([h.media]);

    const asked = h.next(EVENTS.selectionRequest);
    const first = h.controller.fetch();
    h.controller.answerSelection((await asked).id, null);
    await first;
    expect(questions()).toBe(1);

    const edited = toEditableSettings(await h.config.load());
    expect(edited.metadata.pickExactMatch).toBe(false);
    edited.metadata.pickExactMatch = true;
    expect(await h.controller.saveSettings(edited)).toEqual({ ok: true });
    expect(await h.controller.fetch()).toMatchObject({ kind: "done" });
    expect(questions()).toBe(1);
    const op = h.controller.getState().operations![0]!;
    expect(op.mediaFile.matchedMetadata).toMatchObject({ id: 603, verificationStatus: "exact_match" });

    const search = await h.controller.searchMatches(h.controller.getState().files[0]!.id, { mediaType: "movie", title: "matrix reloaded" });
    if (search.kind !== "results") throw new Error(search.kind);
    await h.controller.chooseMatch(search.searchId, 0, { applyToSimilar: false });
    const corrected = h.controller.getState().operations![0]!;
    expect(corrected.mediaFile.matchedMetadata).toMatchObject({ id: 604, verificationStatus: "manual_selection" });
  });
});
