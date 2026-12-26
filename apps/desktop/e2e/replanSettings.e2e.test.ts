/**
 * Changing settings after a fetch in the real built app (see harness.ts):
 * the answered question and a typed name survive, and the new names show
 * without fetching again. Undo brings them back the same way.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanup, createConfig, launchApp } from "./harness";

let tmp: string;
let mediaDir: string;
let electronApp: ElectronApplication;
let page: Page;

const row = (name: string) => page.getByTestId("file-row").filter({ hasText: name });

async function changeSettings(tab: string, change: () => Promise<void>) {
  await page.getByTestId("settings").click();
  await page.getByTestId(`settings-tab-${tab}`).click();
  await change();
  await page.getByTestId("settings-save").click();
  await page.getByTestId("settings-save").waitFor({ state: "detached" });
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-replan-"));
  const configDir = await createConfig(tmp);
  mediaDir = path.join(tmp, "Inbox");
  await mkdir(mediaDir);
  for (const name of ["The.Matrix.1999.mkv", "Inception.2010.mkv", "Inception.2010.en.srt"]) await writeFile(path.join(mediaDir, name), name);
  ({ electronApp, page } = await launchApp(configDir));
  await page.evaluate(() => {
    const w = window as unknown as { questions: number };
    w.questions = 0;
    window.tidytitles.onSelectionRequest(() => (w.questions += 1));
  });
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

describe("changing settings after a fetch", () => {
  it("fetches, asking which movie it is", async () => {
    await page.evaluate((dir) => window.tidytitles.addPaths([dir]), mediaDir);
    await page.getByTestId("file-row").nth(1).waitFor();
    await page.getByTestId("fetch").click();
    const selection = page.getByTestId("selection-dialog");
    await selection.waitFor();
    await selection.getByTestId("selection-option").nth(1).click();
    await selection.getByTestId("selection-select").click();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    await expect(row("The.Matrix").textContent()).resolves.toContain("The Matrix Revisited (2001).mkv");
  });

  it("shows the names of a new template without a second question", async () => {
    await changeSettings("templates", () => page.getByTestId("template-movie").fill("{year} - {title}"));
    await row("The.Matrix").filter({ hasText: "2001 - The Matrix Revisited.mkv" }).waitFor();
    await expect(row("Inception").textContent()).resolves.toContain("2010 - Inception.mkv");
    await expect(page.getByTestId("status-message").textContent()).resolves.toContain("The list shows the new names");
    expect(await page.getByTestId("selection-dialog").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { questions: number }).questions)).toBe(1);
  });

  it("explains a missing output folder and plans once it is fixed", async () => {
    const out = path.join(tmp, "Movies");
    await changeSettings("output", () => page.getByTestId("output-movie").fill(out));
    const error = page.getByTestId("error-dialog");
    await error.waitFor();
    await expect(error.textContent()).resolves.toContain("The movie output folder doesn't exist");
    await page.keyboard.press("Enter");
    await error.waitFor({ state: "detached" });
    await expect(row("The.Matrix").textContent()).resolves.toContain("Not fetched");

    await mkdir(out);
    await changeSettings("output", async () => undefined);
    await row("The.Matrix").filter({ hasText: "2001 - The Matrix Revisited.mkv" }).waitFor();
    expect(await page.evaluate(() => (window as unknown as { questions: number }).questions)).toBe(1);
  });

  it("renames to the names shown", async () => {
    await page.getByTestId("rename").click();
    await page.getByTestId("confirm-rename").getByTestId("confirm").click();
    await page.getByTestId("status-message").filter({ hasText: "Renamed 2 files" }).waitFor();
    for (const name of ["2001 - The Matrix Revisited.mkv", "2010 - Inception.mkv", "2010 - Inception.en.srt"]) {
      expect(existsSync(path.join(tmp, "Movies", name)), name).toBe(true);
    }
    await page.getByTestId("rename-result").getByTestId("ok").click();
  });

  it("shows the new names again after Undo, until Fetch Metadata starts over", async () => {
    await page.getByTestId("undo").click();
    await page.getByTestId("confirm-undo").getByTestId("confirm").click();
    await page.getByTestId("undo-result").getByTestId("ok").click();
    await page.getByTestId("status-message").filter({ hasText: "Undid 2 renames. The list shows the new names." }).waitFor();
    expect(existsSync(path.join(mediaDir, "The.Matrix.1999.mkv"))).toBe(true);
    await row("The.Matrix.1999").filter({ hasText: "2001 - The Matrix Revisited.mkv" }).waitFor();
    await expect(page.getByTestId("rename").textContent()).resolves.toContain("Rename 2");
    expect(await page.evaluate(() => (window as unknown as { questions: number }).questions)).toBe(1);

    await page.getByTestId("fetch").click();
    await page.getByTestId("selection-dialog").getByTestId("selection-skip").click();
    await page.getByTestId("status-message").filter({ hasText: "1 file ready to rename" }).waitFor();
  });
});
