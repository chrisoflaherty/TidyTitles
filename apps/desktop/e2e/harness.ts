import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import type { TidyTitlesApi } from "../src/shared/ipc";

declare global {
  interface Window {
    readonly tidytitles: TidyTitlesApi;
  }
}

export const APP_DIR = path.resolve(import.meta.dirname, "..");
export const MAIN = path.join(APP_DIR, "out-e2e", "main", "index.js");
export const SHOTS = process.env.TIDYTITLES_SCREENSHOT_DIR ?? path.join(APP_DIR, "out-e2e", "screenshots");
export const AUDIO_FIXTURES = path.resolve(APP_DIR, "../../packages/core/tests/fixtures/audio");

// Keys only make the provider menu offer "Auto". The E2E build never calls real services.
export const KEYS = '[api]\ntmdb_api_key = "e2e-not-a-real-key"\ntvdb_api_key = "e2e-not-a-real-key"\n';

export async function createConfig(tmp: string, toml = KEYS) {
  const dir = path.join(tmp, "config");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "config.toml"), toml);
  return dir;
}

export async function launchApp(configDir: string, { resize = true, nativeTheme = true } = {}) {
  // Importing electron can download the development binary. The packaged suite uses its own.
  const { default: electronPath } = await import("electron");
  const electronApp = await _electron.launch({
    executablePath: electronPath as unknown as string,
    args: [MAIN],
    cwd: APP_DIR,
    // Let nativeTheme drive prefers-color-scheme unless the suite wants Playwright's default.
    ...(nativeTheme ? { colorScheme: null } : {}),
    env: { ...process.env, TIDYTITLES_E2E: "1", TIDYTITLES_CONFIG_DIR: configDir, ELECTRON_RUN_AS_NODE: "" },
  });
  try {
    const page = await electronApp.firstWindow();
    if (resize) {
      await electronApp.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.setContentSize(1180, 720);
        win.center();
      });
    }
    await page.waitForSelector(".app:not(.app-loading)");
    return { electronApp, page };
  } catch (error) {
    // The suite hasn't received the application handle yet.
    await electronApp.close();
    throw error;
  }
}

export async function cleanup(app: ElectronApplication | undefined, tmp: string | undefined) {
  try {
    await app?.close();
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

export async function stubOpenDialog(app: ElectronApplication, paths: string[]) {
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog;
  }, paths);
}

export async function screenshotThemes(
  app: ElectronApplication,
  page: Page,
  name: string,
  { delay = 150, waitForLight = true } = {},
) {
  async function setTheme(theme: "light" | "dark", wait = true) {
    await app.evaluate(({ nativeTheme }, t) => {
      nativeTheme.themeSource = t;
    }, theme);
    if (wait) {
      await page.waitForFunction((t) => window.matchMedia("(prefers-color-scheme: dark)").matches === (t === "dark"), theme);
      await page.waitForTimeout(delay);
    }
  }

  try {
    for (const theme of ["light", "dark"] as const) {
      await setTheme(theme);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${theme}.png`) });
    }
  } finally {
    await setTheme("light", waitForLight);
  }
}
