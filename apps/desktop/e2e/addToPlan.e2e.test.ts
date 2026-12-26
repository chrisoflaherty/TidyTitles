/**
 * Adding a file to a fetched list in the real built app (see harness.ts):
 * the answered question and a typed name survive, and only the new file is
 * looked up.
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
const questions = () => page.evaluate(() => (window as unknown as { questions: number }).questions);

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-add-"));
  const configDir = await createConfig(tmp);
  mediaDir = path.join(tmp, "Inbox");
  await mkdir(mediaDir);
  for (const name of ["The.Matrix.1999.mkv", "Inception.2010.mkv"]) await writeFile(path.join(mediaDir, name), name);
  ({ electronApp, page } = await launchApp(configDir));
  await page.evaluate(() => {
    const w = window as unknown as { questions: number };
    w.questions = 0;
    window.tidytitles.onSelectionRequest(() => (w.questions += 1));
  });
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

describe("adding a file after a fetch", () => {
  it("fetches, answers a question, and types a name", async () => {
    await page.evaluate((dir) => window.tidytitles.addPaths([dir]), mediaDir);
    await page.getByTestId("file-row").nth(1).waitFor();
    await page.getByTestId("fetch").click();
    const selection = page.getByTestId("selection-dialog");
    await selection.waitFor();
    await selection.getByTestId("selection-option").nth(1).click();
    await selection.getByTestId("selection-select").click();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    await page.evaluate(async () => {
      const { files } = await window.tidytitles.getState();
      await window.tidytitles.setFileName(files.find((f) => f.name.startsWith("Inception"))!.id, "My Dream Movie");
    });
    await row("Inception").filter({ hasText: "My Dream Movie.mkv" }).waitFor();
  });

  it("keeps the names and shows the new file as not fetched", async () => {
    const added = path.join(mediaDir, "Breaking.Bad.S01E01.mkv");
    await writeFile(added, "episode");
    await page.evaluate((file) => window.tidytitles.addPaths([file]), added);
    await row("Breaking.Bad").filter({ hasText: "Not fetched" }).waitFor();
    await expect(row("The.Matrix").textContent()).resolves.toContain("The Matrix Revisited (2001).mkv");
    await expect(row("Inception").textContent()).resolves.toContain("My Dream Movie.mkv");
    expect(await page.getByTestId("rename").isDisabled()).toBe(true);
  });

  it("fetches the new file without a second question and renames everything", async () => {
    await page.getByTestId("fetch").click();
    await page.getByTestId("status-message").filter({ hasText: "3 files ready to rename" }).waitFor();
    expect(await questions()).toBe(1);
    await page.getByTestId("rename").click();
    await page.getByTestId("confirm-rename").getByTestId("confirm").click();
    await page.getByTestId("status-message").filter({ hasText: "Renamed 3 files" }).waitFor();
    for (const name of ["The Matrix Revisited (2001).mkv", "My Dream Movie.mkv"]) {
      expect(existsSync(path.join(mediaDir, name)), name).toBe(true);
    }
  });
});
