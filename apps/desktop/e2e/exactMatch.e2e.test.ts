/**
 * End-to-end: the setting that takes the only movie with the file's title
 * and year instead of asking. Real built app (`out-e2e/`), fake providers,
 * no network, a temporary config directory.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cleanup, createConfig, launchApp, stubOpenDialog } from "./harness";

let tmp: string;
let configDir: string;
let mediaDir: string;
let electronApp: ElectronApplication;
let page: Page;

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-e2e-exact-"));
  mediaDir = path.join(tmp, "Movies");
  await mkdir(mediaDir, { recursive: true });
  configDir = await createConfig(tmp, '[api]\ntmdb_api_key = "e2e-not-a-real-key"\n');
  await writeFile(path.join(mediaDir, "The.Matrix.1999.1080p.BluRay.mkv"), "");
  ({ electronApp, page } = await launchApp(configDir, { resize: false }));
}, 60_000);

afterAll(() => cleanup(electronApp, tmp));

it("matches without a question once the setting is on, and says so on the row", async () => {
  await page.getByTestId("settings").click();
  const dialog = page.getByTestId("settings-dialog");
  await dialog.getByTestId("settings-tab-providers").click();
  const box = dialog.getByRole("checkbox", { name: /exactly one result has the same title and year/ });
  expect(await box.isChecked()).toBe(false);
  await box.check();
  await dialog.getByTestId("settings-save").click();
  await dialog.waitFor({ state: "detached" });
  expect(await readFile(path.join(configDir, "config.toml"), "utf8")).toContain("pick_exact_match = true");

  await stubOpenDialog(electronApp, [mediaDir]);
  await page.getByTestId("add-folder").click();
  await page.getByTestId("file-row").first().waitFor();
  await page.getByTestId("fetch").click();
  // An open question would keep this from appearing.
  await page.getByTestId("status-message").filter({ hasText: "ready to rename" }).waitFor();
  const row = page.getByTestId("file-row").first();
  await row.filter({ hasText: "The Matrix (1999).mkv" }).waitFor();
  await row.filter({ hasText: "Exact match" }).waitFor();
});
