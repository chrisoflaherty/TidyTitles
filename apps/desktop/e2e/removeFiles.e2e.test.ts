/**
 * Removing a file after a fetch in the real built app (see harness.ts): the
 * answered question and a typed name survive, and the rest can be renamed
 * without fetching again.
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
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-remove-"));
  const configDir = await createConfig(tmp);
  mediaDir = path.join(tmp, "Inbox");
  await mkdir(mediaDir);
  for (const name of ["Breaking.Bad.S01E01.mkv", "Inception.2010.1080p.mkv", "Inception.2010.720p.mkv", "The.Matrix.1999.mkv"]) {
    await writeFile(path.join(mediaDir, name), name);
  }
  ({ electronApp, page } = await launchApp(configDir));
  await page.evaluate(() => {
    const w = window as unknown as { questions: number };
    w.questions = 0;
    window.tidytitles.onSelectionRequest(() => (w.questions += 1));
  });
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

describe("removing files after a fetch", () => {
  it("fetches, asking which movie it is", async () => {
    await page.evaluate((dir) => window.tidytitles.addPaths([dir]), mediaDir);
    await page.getByTestId("file-row").nth(3).waitFor();
    await page.getByTestId("fetch").click();
    const selection = page.getByTestId("selection-dialog");
    await selection.waitFor();
    await selection.getByTestId("selection-option").nth(1).click();
    await selection.getByTestId("selection-select").click();
    await row("The.Matrix").filter({ hasText: "The Matrix Revisited (2001).mkv" }).waitFor();
    await row("Inception.2010.1080p").filter({ hasText: "Duplicate name" }).waitFor();
  });

  it("removes files with the keyboard; the others keep their names and can be renamed", async () => {
    await row("Breaking.Bad").click();
    await page.keyboard.press("Delete");
    await row("Breaking.Bad").waitFor({ state: "detached" });
    await expect(row("The.Matrix").textContent()).resolves.toContain("The Matrix Revisited (2001).mkv");
    await expect(page.getByTestId("status-message").textContent()).resolves.toContain("Removed 1 file from the list");
    expect(await page.getByTestId("rename").isEnabled()).toBe(true);

    // The next row is selected; without it, the duplicate gets the name.
    await page.keyboard.press("Delete");
    await row("Inception.2010.720p").waitFor({ state: "detached" });
    await row("Inception.2010.1080p").filter({ hasText: "Inception (2010).mkv" }).waitFor();
    await expect(row("Inception.2010.1080p").textContent()).resolves.not.toContain("Duplicate name");

    await page.getByTestId("rename").click();
    await page.getByTestId("confirm-rename").getByTestId("confirm").click();
    await page.getByTestId("status-message").filter({ hasText: "Renamed 2 files" }).waitFor();
    for (const name of ["The Matrix Revisited (2001).mkv", "Inception (2010).mkv", "Breaking.Bad.S01E01.mkv", "Inception.2010.720p.mkv"]) {
      expect(existsSync(path.join(mediaDir, name)), name).toBe(true);
    }
    expect(await questions()).toBe(1);
  });
});
