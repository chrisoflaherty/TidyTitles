/**
 * End-to-end: a rename is done before its cover art. The open summary gets
 * the count when the downloads finish, and a cover host that never answers
 * does not keep the app from quitting.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, createConfig, launchApp } from "./harness";

let tmp: string;
let inbox: string;
let electronApp: ElectronApplication;
let page: Page;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-covers-"));
  inbox = path.join(tmp, "Inbox");
  await mkdir(inbox);
  await writeFile(path.join(inbox, "Inception.2010.720p.mkv"), "INCEPTION");
  ({ electronApp, page } = await launchApp(await createConfig(tmp)));
}, 60_000);

afterEach(() => cleanup(electronApp, tmp));

/** Rename with cover art on while the cover host does not answer. */
async function renameWithHeldCovers() {
  await electronApp.evaluate(() => {
    globalThis.__tidytitlesE2eHoldCovers = new Promise((resolve) => {
      (globalThis as { __releaseCovers?: () => void }).__releaseCovers = resolve;
    });
  });
  await page.evaluate((dir) => window.tidytitles.addPaths([dir]), inbox);
  await page.getByTestId("cover-art").check();
  await page.getByTestId("fetch").click();
  await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
  await page.getByTestId("rename").click();
  await page.getByTestId("confirm").click();
  const result = page.getByTestId("rename-result");
  await result.filter({ hasText: "Cover art downloadedDownloading…" }).waitFor();
  expect(existsSync(path.join(inbox, "Inception (2010).mkv"))).toBe(true);
  expect(existsSync(path.join(inbox, "poster.jpg"))).toBe(false);
  return result;
}

describe("cover art after a rename", () => {
  it("shows the summary at once and the count when the covers are there", async () => {
    const result = await renameWithHeldCovers();
    await electronApp.evaluate(() => (globalThis as { __releaseCovers?: () => void }).__releaseCovers!());
    await result.filter({ hasText: "Cover art downloaded1" }).waitFor();
    expect(existsSync(path.join(inbox, "poster.jpg"))).toBe(true);
    await expect(page.getByTestId("status-message").textContent()).resolves.toContain(
      "Renamed 1 file; cover art downloaded for 1 file",
    );
  });

  /** Quit from the menu's command, with the question answered by its button. */
  async function quit(button: "Keep Downloading" | "Quit Anyway") {
    await electronApp.evaluate(({ app, dialog }, label) => {
      const asked: string[] = [];
      (globalThis as { __asked?: string[] }).__asked = asked;
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { message, buttons } = args.at(-1) as { message: string; buttons: string[] };
        asked.push(message);
        return { response: buttons.indexOf(label), checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      setTimeout(() => app.quit(), 0);
    }, button);
  }

  const asked = () => electronApp.evaluate(() => (globalThis as { __asked?: string[] }).__asked);

  it("keeps downloading when the user decides against quitting", async () => {
    const result = await renameWithHeldCovers();
    await quit("Keep Downloading");
    await expect.poll(asked).toEqual(["Cover art is still downloading"]);
    await electronApp.evaluate(() => (globalThis as { __releaseCovers?: () => void }).__releaseCovers!());
    await result.filter({ hasText: "Cover art downloaded1" }).waitFor();
    expect(existsSync(path.join(inbox, "poster.jpg"))).toBe(true);
  });

  it("quits anyway while the cover host does not answer", async () => {
    await renameWithHeldCovers();
    const closed = electronApp.waitForEvent("close", { timeout: 5_000 });
    await quit("Quit Anyway");
    await closed;
    expect(await readdir(inbox)).toEqual(["Inception (2010).mkv"]);
  });

  it("does not ask during a system shutdown", async () => {
    await renameWithHeldCovers();
    const closed = electronApp.waitForEvent("close", { timeout: 5_000 });
    await electronApp.evaluate(({ dialog, powerMonitor }) => {
      dialog.showMessageBox = (() => new Promise(() => {})) as typeof dialog.showMessageBox;
      powerMonitor.emit("shutdown");
    });
    await electronApp.evaluate(({ app }) => void setTimeout(() => app.quit(), 0));
    await closed;
  });

  it.runIf(process.platform === "darwin")("goes on downloading when only the window is closed", async () => {
    await renameWithHeldCovers();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    await expect.poll(windows).toBe(0);
    // Asking opens the window again; a message box without one blocks the main process.
    await quit("Keep Downloading");
    await expect.poll(asked).toEqual(["Cover art is still downloading"]);
    expect(await windows()).toBe(1);
    await electronApp.evaluate(() => (globalThis as { __releaseCovers?: () => void }).__releaseCovers!());
    await expect.poll(() => existsSync(path.join(inbox, "poster.jpg"))).toBe(true);
  });
});
