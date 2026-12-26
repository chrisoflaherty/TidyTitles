/**
 * End-to-end: a multi-episode file gets one name for both episodes, and the
 * episode order and metadata language are chosen in Settings and saved to
 * config.toml. Real built app (`out-e2e/`), fake providers, no network, a
 * temporary config directory.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHOTS, cleanup, createConfig, launchApp, stubOpenDialog } from "./harness";

let tmp: string;
let configDir: string;
let mediaDir: string;
let electronApp: ElectronApplication;
let page: Page;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-episodes-"));
  mediaDir = path.join(tmp, "Shows");
  await mkdir(mediaDir, { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  // Only a TMDB key, so TV lookups (and the order notes) are TMDB's.
  configDir = await createConfig(tmp, '[api]\ntmdb_api_key = "e2e-not-a-real-key"\n');
  await writeFile(path.join(mediaDir, "Breaking.Bad.S01E01E02.720p.HDTV.mkv"), "");

  ({ electronApp, page } = await launchApp(configDir, { resize: false }));
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

describe("episodes", () => {
  it("names a two-episode file with both episodes", async () => {
    await stubOpenDialog(electronApp, [mediaDir]);
    await page.getByTestId("add-folder").click();
    await page.getByTestId("file-row").first().waitFor();
    await page.getByTestId("fetch").click();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    const row = page.getByTestId("file-row").first();
    await row.filter({ hasText: "Breaking Bad - S01E01-E02 - Pilot & Cat's in the Bag....mkv" }).waitFor();
  });

  it("rejects an unknown episode and keeps the multi-episode match", async () => {
    await page.getByTestId("row-actions").click();
    await page.getByTestId("row-action-changeMatch").click();
    const dialog = page.getByTestId("match-dialog");
    await dialog.getByTestId("match-option").first().waitFor();
    await dialog.getByTestId("match-episode").fill("99");
    await dialog.getByTestId("match-use").click();
    await dialog.getByTestId("match-message").filter({ hasText: "has no season 1, episode 99" }).waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    await expect(page.getByTestId("file-row").textContent()).resolves.toContain("S01E01-E02 - Pilot & Cat's in the Bag...");
  });

  it("chooses the episode order and metadata language in Settings", async () => {
    await page.getByTestId("settings").click();
    const dialog = page.getByTestId("settings-dialog");
    await dialog.getByTestId("settings-tab-providers").click();
    const order = dialog.getByTestId("episode-order");
    await expect(order.locator("option").allTextContents()).resolves.toEqual([
      "Aired",
      "DVD (only some shows on TMDB)",
      "Absolute",
    ]);
    await order.selectOption("dvd");
    await dialog.getByTestId("episode-order-hint").filter({ hasText: "DVD episode group" }).waitFor();
    await dialog.getByTestId("metadata-language").selectOption({ label: "German" });
    await page.screenshot({ path: path.join(SHOTS, "06-settings-episodes-language.png") });

    await dialog.getByTestId("settings-save").click();
    await dialog.waitFor({ state: "detached" });
    const toml = await readFile(path.join(configDir, "config.toml"), "utf8");
    expect(toml).toContain('[tv]\nepisode_order = "dvd"');
    expect(toml).toContain('[metadata]\nlanguage = "de-DE"');

    await page.getByTestId("settings").click();
    await dialog.getByTestId("settings-tab-providers").click();
    await expect(dialog.getByTestId("episode-order").inputValue()).resolves.toBe("dvd");
    await expect(dialog.getByTestId("metadata-language").inputValue()).resolves.toBe("de-DE");
  });
});
