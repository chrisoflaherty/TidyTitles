/**
 * End-to-end: a watch folder that does not answer (a dead network share).
 * The window opens, settings are saved, and the app quits without waiting
 * for it; once it answers, the window shows the files already there.
 *
 * The listing is held back by a script loaded before the app (`-r`), which
 * wraps `readdir` for the one folder; nothing in the app knows about it.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import electronPath from "electron";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP_DIR = path.resolve(import.meta.dirname, "..");
const MAIN = path.join(APP_DIR, "out-e2e", "main", "index.js");

declare global {
  var __holdSlowFolder: () => void;
  var __releaseSlowFolder: () => void;
}

const HOOK = `
const fsp = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const readdir = fsp.readdir;
let wait;
globalThis.__holdSlowFolder = () => {
  wait = new Promise((resolve) => (globalThis.__releaseSlowFolder = resolve));
};
globalThis.__holdSlowFolder();
fsp.readdir = async (dir, ...rest) => {
  if (String(dir).endsWith("SlowShare")) await wait;
  return readdir(dir, ...rest);
};
syncBuiltinESMExports();
`;

let tmp: string;
let electronApp: ElectronApplication;
let page: Page;
let closed = false;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-slow-"));
  const configDir = path.join(tmp, "config");
  const share = path.join(tmp, "SlowShare");
  await mkdir(configDir);
  await mkdir(share);
  await writeFile(path.join(share, "Already.There.2001.mkv"), "OLD");
  await writeFile(path.join(tmp, "hook.cjs"), HOOK);
  await writeFile(
    path.join(configDir, "config.toml"),
    `[api]\ntmdb_api_key = "e2e-not-a-real-key"\ntvdb_api_key = "e2e-not-a-real-key"\n\n` +
      `[watch]\nenabled = true\nfolders = [${JSON.stringify(share)}]\nrecursive = true\nsettle_seconds = 2\n`,
  );
  electronApp = await _electron.launch({
    executablePath: electronPath as unknown as string,
    args: ["-r", path.join(tmp, "hook.cjs"), MAIN],
    cwd: APP_DIR,
    env: { ...process.env, TIDYTITLES_E2E: "1", TIDYTITLES_CONFIG_DIR: configDir, ELECTRON_RUN_AS_NODE: "" },
  });
  page = await electronApp.firstWindow();
  await page.waitForSelector(".app:not(.app-loading)");
}, 60_000);

afterAll(async () => {
  if (!closed) await electronApp?.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("a watch folder that does not answer", () => {
  it("does not hold back the window, which says the folder is being listed", async () => {
    await page.getByTestId("watch-activity-open").click();
    const dialog = page.getByTestId("watch-activity");
    await expect.poll(() => dialog.getByTestId("watch-overview").textContent()).toContain("listing the files already there");
    await expect(dialog.getByTestId("watch-process-existing").isDisabled()).resolves.toBe(true);
    await dialog.getByRole("button", { name: "Done" }).click();
  });

  it("does not hold back saving the settings", async () => {
    await page.getByTestId("settings").click();
    await page.getByTestId("settings-tab-watch").click();
    await page.getByTestId("watch-settle").fill("3"); // restarts watching
    await page.getByTestId("settings-save").click();
    await page.getByTestId("settings-save").waitFor({ state: "detached", timeout: 5_000 });
  });

  it("shows the files already there once it answers", async () => {
    await electronApp.evaluate(() => globalThis.__releaseSlowFolder());
    await page.getByTestId("watch-activity-open").click();
    const button = page.getByTestId("watch-process-existing");
    await expect.poll(() => button.textContent()).toBe("Process 1 Existing File");
    await expect(button.isEnabled()).resolves.toBe(true);
  });

  it("does not hold back quitting", async () => {
    await page.getByRole("button", { name: "Done" }).click();
    await electronApp.evaluate(() => globalThis.__holdSlowFolder());
    await page.getByTestId("settings").click();
    await page.getByTestId("settings-tab-watch").click();
    await page.getByTestId("watch-settle").fill("4");
    await page.getByTestId("settings-save").click();
    await expect.poll(() => page.getByTestId("watch-activity-open").getAttribute("title")).toContain("listing the files already there");
    await electronApp.close();
    closed = true;
  }, 10_000);
});
