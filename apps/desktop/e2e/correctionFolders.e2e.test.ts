/**
 * What a correction reads from the disk, in the real built app (see
 * harness.ts): the corrected file's folder again, the others as the fetch
 * found them, and a rename that checks every file.
 */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanup, createConfig, launchApp } from "./harness";

let tmp: string;
let mediaDir: string;
let electronApp: ElectronApplication;
let page: Page;

const media = (rel: string) => path.join(mediaDir, rel);
const row = (name: string) => page.getByTestId("file-row").filter({ hasText: name });

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-folders-"));
  const configDir = await createConfig(tmp);
  mediaDir = path.join(tmp, "Inbox");
  for (const rel of ["a/Inception.2010.mkv", "b/The.Office.S01E01.mkv", "b/The.Office.S01E01.en.srt", "c/The.Office.S01E02.mkv"]) {
    await mkdir(path.dirname(media(rel)), { recursive: true });
    await writeFile(media(rel), rel);
  }
  ({ electronApp, page } = await launchApp(configDir));
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

it("reads the corrected file's folder, keeps the others, and renames safely", async () => {
  await page.getByTestId("recursive").check();
  await page.evaluate((dir) => window.tidytitles.addPaths([dir]), mediaDir);
  await page.getByTestId("file-row").nth(2).waitFor();
  await page.getByTestId("fetch").click();
  await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();

  // After the fetch: a subtitle for each of two files, and one goes away.
  await writeFile(media("a/Inception.2010.srt"), "late a");
  await writeFile(media("c/The.Office.S01E02.srt"), "late c");
  await rm(media("b/The.Office.S01E01.en.srt"));

  await row("Inception.2010").click();
  await page.keyboard.press("F2");
  const input = page.getByTestId("name-dialog").getByTestId("name-input");
  await expect.poll(() => input.inputValue()).toBe("Inception (2010)");
  await input.fill("Dream");
  await page.keyboard.press("Enter");
  await page.locator(".assoc-row").filter({ hasText: "Dream.srt" }).waitFor();
  await expect(page.locator(".assoc-row").allTextContents()).resolves.toHaveLength(2);

  await page.getByTestId("rename").click();
  await page.getByTestId("confirm").click();
  const result = page.getByTestId("rename-result");
  await result.waitFor();
  await expect(result.textContent()).resolves.toContain("Renamed 3 files");
  await expect(result.textContent()).resolves.toContain("The.Office.S01E01.en.srt");

  await expect(readdir(media("a"))).resolves.toEqual(["Dream.mkv", "Dream.srt"]);
  await expect(readdir(media("b"))).resolves.toEqual(["The Office - S01E01 - Downsize.mkv"]);
  const kept = await readdir(media("c"));
  expect(kept).toHaveLength(2);
  expect(kept).toContain("The.Office.S01E02.srt");
  await expect(readFile(media("c/The.Office.S01E02.srt"), "utf8")).resolves.toBe("late c");
});
