/** Names appear in the real window while another lookup still hangs (see harness.ts). */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHOTS, cleanup, createConfig, launchApp, screenshotThemes } from "./harness";

let tmp: string;
let electronApp: ElectronApplication;
let page: Page;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-early-"));
  const configDir = await createConfig(tmp);
  const media = path.join(tmp, "media");
  await mkdir(media, { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  const names = [
    "Breaking.Bad.S01E01.720p.mkv",
    "Breaking.Bad.S01E02.720p.mkv",
    "Held.Film.2015.mkv",
    "Inception.2010.1080p.mkv",
    "Inception.2010.720p.mkv",
    "Queen - Bohemian Rhapsody.mp3",
    "The.Office.S01E01.mkv",
    "Unknown.Film.2021.mkv",
  ];
  for (const name of names) await writeFile(path.join(media, name), "");
  ({ electronApp, page } = await launchApp(configDir));
  await page.evaluate((dir) => window.tidytitles.addPaths([dir]), media);
  await page.getByTestId("file-row").nth(names.length - 1).waitFor();
}, 90_000);

afterAll(() => cleanup(electronApp, tmp));

const row = (text: string) => page.getByTestId("file-row").filter({ hasText: text });
/** Top and height of every row. */
const boxes = () =>
  page.getByTestId("file-row").evaluateAll((rows) => rows.map((r) => [r.getBoundingClientRect().top, r.getBoundingClientRect().height]));
const release = () => electronApp.evaluate(() => globalThis.__tidytitlesHeldSearches!.splice(0).forEach((answer) => answer()));

describe("names while fetching", () => {
  it("shows names while one lookup hangs, then the plan, without moving a row", async () => {
    const before = await boxes();
    await page.getByTestId("fetch").click();
    await row("Inception.2010.720p.mkv").getByTestId("early-name").waitFor();
    await expect(row("Inception.2010.720p.mkv").textContent()).resolves.toContain("Inception (2010).mkv");
    await expect(row("Held.Film.2015.mkv").textContent()).resolves.toContain("Not fetched");
    await expect(page.getByTestId("rename").isDisabled()).resolves.toBe(true);
    expect(await page.getByTestId("row-actions").count()).toBe(0);
    expect((await page.evaluate(() => window.tidytitles.getState())).operations).toBeNull();
    expect(await boxes()).toEqual(before);
    await screenshotThemes(electronApp, page, "early-names");

    await release();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    expect(await page.getByTestId("early-name").count()).toBe(0);
    // The plan has the last word: two files would get the same name.
    await expect(page.getByTestId("status-badge").filter({ hasText: "Duplicate name" }).count()).resolves.toBe(1);
    await expect(page.getByTestId("rename").isDisabled()).resolves.toBe(false);
    expect(await boxes()).toEqual(before);
  });

  it("clears the names when the fetch is stopped", async () => {
    await page.getByTestId("fetch").click();
    await page.getByTestId("early-name").first().waitFor();
    await page.getByTestId("status-stop").click();
    await page.getByTestId("status-message").filter({ hasText: "Fetch canceled" }).waitFor();
    expect(await page.getByTestId("early-name").count()).toBe(0);
    await expect(row("Inception.2010.720p.mkv").textContent()).resolves.toContain("Not fetched");
    await release();
  });
});
