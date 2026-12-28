/**
 * Correcting matches and names in the real built app (see harness.ts
 * for the harness): search with other words, give a show to the other
 * episodes, re-checked conflicts, a typed name with its subtitle, music
 * search, clearing a match, and the renamed files on disk.
 *
 * Screenshots (light and dark) go to $TIDYTITLES_SCREENSHOT_DIR, default
 * out-e2e/screenshots.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHOTS, cleanup, createConfig, launchApp, screenshotThemes } from "./harness";

const MEDIA = [
  "The.Office.S01E01.mkv",
  "The.Office.S01E02.mkv",
  "The.Office.S01E03.mkv",
  "Inception.2010.mkv",
  "Unknown.Film.2021.mkv",
  "Unknown.Film.2021.en.srt",
  "music/Daft Punk - One More Time.flac",
];

let tmp: string;
let mediaDir: string;
let electronApp: ElectronApplication;
let page: Page;

const media = (rel: string) => path.join(mediaDir, rel);
const row = (name: string) => page.getByTestId("file-row").filter({ hasText: name });
const statusOf = (name: string) => row(name).getByTestId("status-badge");

const shoot = (name: string) => screenshotThemes(electronApp, page, name);

/** Wait until main is idle again after a change. */
const idle = () => page.waitForFunction(async () => (await window.tidytitles.getState()).busy === null);

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-correct-"));
  const configDir = await createConfig(tmp);
  mediaDir = path.join(tmp, "Inbox");
  await mkdir(path.join(mediaDir, "music"), { recursive: true });
  await mkdir(SHOTS, { recursive: true });
  for (const rel of MEDIA) await writeFile(media(rel), rel);

  ({ electronApp, page } = await launchApp(configDir));
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

describe("correcting matches and names", () => {
  it("fetches the list", async () => {
    await page.getByTestId("recursive").check();
    await page.evaluate((dir) => window.tidytitles.addPaths([dir]), mediaDir);
    await page.getByTestId("file-row").nth(5).waitFor();
    expect(await page.getByTestId("row-actions").count()).toBe(0);
    await page.getByTestId("fetch").click();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    await expect(row("The.Office.S01E02").textContent()).resolves.toContain("The Office - S01E02 - Work Experience.mkv");
    await expect(statusOf("Unknown.Film").textContent()).resolves.toBe("No match");
    expect(await page.getByTestId("row-actions").count()).toBe(6);
  });

  it("rejects malformed correction arguments in main", async () => {
    await expect(page.evaluate(() => window.tidytitles.getMatchContext("1" as unknown as number))).rejects.toThrow(/fileId/);
    await expect(
      page.evaluate(() => window.tidytitles.searchMatches(1, { mediaType: "movie", title: "x", path: "/etc" } as never)),
    ).rejects.toThrow(/unknown query field/);
    await expect(page.evaluate(() => window.tidytitles.setFileName(1, 5 as unknown as string))).rejects.toThrow(/name/);
  });

  it("gives another show to every episode of the season in one change", async () => {
    await row("The.Office.S01E01").getByTestId("row-actions").click();
    await page.getByTestId("row-menu").waitFor();
    await shoot("10-row-actions-menu");
    await page.getByTestId("row-action-changeMatch").click();

    const dialog = page.getByTestId("match-dialog");
    await dialog.getByTestId("match-option").first().waitFor();
    // It starts with what the fetch searched for.
    await expect(dialog.getByTestId("match-title").inputValue()).resolves.toBe("The Office");
    await expect(dialog.getByTestId("match-season").inputValue()).resolves.toBe("1");
    await expect(dialog.getByTestId("match-episode").inputValue()).resolves.toBe("1");
    expect(await dialog.getByTestId("match-option").count()).toBe(1);

    await dialog.getByTestId("match-title").fill("Office");
    await dialog.getByTestId("match-title").press("Enter");
    await dialog.getByTestId("match-message").filter({ hasText: "2 results" }).waitFor();
    await expect(dialog.getByTestId("match-apply-similar").textContent()).resolves.toBe(
      "Also use this show for the 2 other files named “The Office”",
    );
    await shoot("11-change-match-dialog");
    await dialog.getByTestId("match-use").click();
    await dialog.waitFor({ state: "detached" });
    await idle();

    for (const [e, title] of [
      [1, "Pilot"],
      [2, "Diversity Day"],
      [3, "Health Care"],
    ] as const) {
      await expect(row(`The.Office.S01E0${e}`).textContent()).resolves.toContain(`The Office (US) - S01E0${e} - ${title}.mkv`);
      await expect(statusOf(`The.Office.S01E0${e}`).textContent()).resolves.toBe("Selected");
    }
  });

  it("matches a file with no match from the keyboard, and re-checks conflicts", async () => {
    await row("Unknown.Film.2021.mkv").click();
    await page.keyboard.press("Enter");
    const dialog = page.getByTestId("match-dialog");
    await dialog.waitFor();
    await dialog.getByTestId("match-message").filter({ hasText: "Nothing found" }).waitFor();
    await dialog.getByTestId("match-title").fill("Inception");
    await dialog.getByTestId("match-year").fill("");
    await page.keyboard.press("Enter");
    await dialog.getByTestId("match-option").first().waitFor();
    // Enter on the selected result uses it.
    await dialog.getByTestId("match-option").first().locator("input").focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await idle();
    // Inception.2010.mkv already gets that name, so the corrected file yields.
    await expect(statusOf("Unknown.Film.2021.mkv").textContent()).resolves.toBe("Duplicate name");
    await expect(statusOf("Inception.2010").textContent()).resolves.toBe("Auto-matched");
  });

  it("types a new name, refusing an invalid one, and the subtitle follows", async () => {
    await row("Unknown.Film.2021.mkv").click();
    await page.keyboard.press("F2");
    const dialog = page.getByTestId("name-dialog");
    const input = dialog.getByTestId("name-input");
    await expect.poll(() => input.inputValue()).toBe("Inception (2010)");
    await input.fill("Inception: Extended");
    await page.keyboard.press("Enter");
    await dialog.getByTestId("name-error").waitFor();
    await expect(input.getAttribute("aria-invalid")).resolves.toBe("true");
    await shoot("12-edit-name-error");

    await input.fill("Inception (2010) Extended");
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await idle();
    await expect(statusOf("Unknown.Film.2021.mkv").textContent()).resolves.toBe("Selected");
    await expect(row("Unknown.Film.2021.mkv").getByTestId("name-edited").textContent()).resolves.toBe("Edited");
    await expect(row("Unknown.Film.2021.mkv").textContent()).resolves.toContain("Inception (2010) Extended.mkv");
    await expect(page.locator(".assoc-row").filter({ hasText: "Unknown.Film.2021.en.srt" }).textContent()).resolves.toContain(
      "Inception (2010) Extended.en.srt",
    );
  });

  it("searches for music by title, artist, and album", async () => {
    await row("Daft Punk").getByTestId("row-actions").click();
    await page.getByTestId("row-action-changeMatch").click();
    const dialog = page.getByTestId("match-dialog");
    await dialog.waitFor();
    await expect.poll(() => dialog.getByTestId("match-artist").inputValue()).toBe("Daft Punk");
    expect(await dialog.getByTestId("match-type").count()).toBe(0);
    await dialog.getByTestId("match-title").fill("Digital Love");
    await dialog.getByTestId("match-artist").fill("Queen");
    await dialog.getByTestId("match-search").click();
    await dialog.getByTestId("match-message").filter({ hasText: "Nothing found for “Digital Love”" }).waitFor();
    await dialog.getByTestId("match-artist").fill("Daft Punk");
    await dialog.getByTestId("match-search").click();
    await dialog.getByTestId("match-message").filter({ hasText: "2 results" }).waitFor();
    await dialog.getByTestId("match-album").fill("Discovery");
    await dialog.getByTestId("match-search").click();
    await dialog.getByTestId("match-message").filter({ hasText: "1 result for “Digital Love”" }).waitFor();
    await dialog.getByTestId("match-use").click();
    await dialog.waitFor({ state: "detached" });
    await idle();
    await expect(row("Daft Punk").textContent()).resolves.toContain("03 - Digital Love.flac");
  });

  it("clears a match from the context menu", async () => {
    await row("Inception.2010").click({ button: "right" });
    await page.getByTestId("row-action-clearMatch").click();
    await expect.poll(() => statusOf("Inception.2010").textContent()).toBe("Left alone");
    await idle();
    await shoot("13-table-after-corrections");
  });

  it("renames to the corrected names on disk", async () => {
    await page.getByTestId("rename").click();
    await page.getByTestId("confirm-rename").waitFor();
    await page.getByTestId("confirm").click();
    const result = page.getByTestId("rename-result");
    await result.waitFor();
    await expect(result.textContent()).resolves.toContain("Renamed 5 files");
    await result.getByTestId("ok").click();

    expect(existsSync(media("The Office (US) - S01E01 - Pilot.mkv"))).toBe(true);
    expect(existsSync(media("The Office (US) - S01E02 - Diversity Day.mkv"))).toBe(true);
    expect(existsSync(media("The Office (US) - S01E03 - Health Care.mkv"))).toBe(true);
    expect(await readFile(media("Inception (2010) Extended.mkv"), "utf8")).toBe("Unknown.Film.2021.mkv");
    expect(await readFile(media("Inception (2010) Extended.en.srt"), "utf8")).toBe("Unknown.Film.2021.en.srt");
    expect(await readFile(media("music/Daft Punk/Discovery (2001)/03 - Digital Love.flac"), "utf8")).toBe(
      "music/Daft Punk - One More Time.flac",
    );
    expect(await readFile(media("Inception.2010.mkv"), "utf8")).toBe("Inception.2010.mkv");
    expect(await page.getByTestId("row-actions").count()).toBe(0);
  });

  it("gives the right album to every track of a folder, or to none when canceled", async () => {
    const tracks = ["Aerodynamic", "Crescendolls", "Face to Face", "Rollin and Scratchin"];
    await mkdir(media("album"));
    for (const track of tracks) await writeFile(media(`album/${track}.flac`), track);
    await page.getByTestId("clear").click();
    await page.evaluate((dir) => window.tidytitles.addPaths([dir]), media("album"));
    await page.getByTestId("fetch").click();
    // The wrong album, once for the folder.
    await page.getByTestId("selection-option").first().click();
    await page.getByTestId("selection-select").click();
    await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
    for (const track of tracks) await expect(row(track).textContent()).resolves.toContain("Alive 2007");

    const choose = async (option: number) => {
      await row("Aerodynamic").click();
      await page.keyboard.press("Enter");
      await page.getByTestId("match-option").nth(option).click();
      await page.getByTestId("match-apply-album").getByRole("checkbox").check();
      await page.getByTestId("match-use").click();
    };
    // This album's lookup never answers.
    await choose(2);
    await page.getByTestId("match-message").filter({ hasText: "Looking up the album’s tracks…" }).waitFor();
    await shoot("14-album-lookup");
    await page.keyboard.press("Escape");
    await page.getByTestId("match-dialog").waitFor({ state: "detached" });
    await idle();
    for (const track of tracks) await expect(row(track).textContent()).resolves.toContain("Alive 2007");

    await choose(1);
    await page.getByTestId("status-message").filter({ hasText: "Matched 3 files to Discovery; 1 file not found on it" }).waitFor();
    for (const track of tracks.slice(0, 3)) await expect(row(track).textContent()).resolves.toContain("Discovery");
    await expect(row("Rollin").textContent()).resolves.toContain("Alive 2007");
  });
});
