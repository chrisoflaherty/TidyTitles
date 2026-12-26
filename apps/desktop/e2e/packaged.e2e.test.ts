/**
 * Smoke test of the packaged app (`npm run package` first): it starts, its
 * window loads, and core works inside the asar: config.toml is parsed
 * (smol-toml) and validated (zod), templates render, and music-metadata
 * reads ID3 tags from a real file. No network: the only file is music and
 * the provider is TMDB, so the music lookup uses a null provider.
 *
 * The tag writer is checked inside both shipped bundles: core (from source)
 * renames a FLAC file with `[write_metadata] music_tags` and records it, and
 * the packaged app's Undo, then the packaged CLI bundle's `undo`, must put
 * the file back byte for byte (which rewrites its tags).
 */

import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron, type ElectronApplication } from "playwright-core";
import { afterAll, describe, expect, it } from "vitest";
import {
  ConfigService,
  RenameSession,
  createArtist,
  createRenameOperation,
  createTrack,
  parseSettings,
} from "@tidytitles/core";
import { APP_DIR, AUDIO_FIXTURES, cleanup, createConfig } from "./harness";

const FLAC = path.join(AUDIO_FIXTURES, "tagged.flac");

/** Rename `source` with tag writing on (core from source) and record it in `configDir`'s history. */
async function taggedRename(configDir: string, source: string): Promise<void> {
  const config = new ConfigService({ configDir, cacheDir: path.join(configDir, "cache"), env: {} });
  const settings = parseSettings(await readFile(config.configFile, "utf8"));
  settings.writeMetadata.musicTags = true;
  const session = new RenameSession(settings, { config, requireApiKeys: false, cache: false });
  const ops = [
    createRenameOperation({
      source,
      destination: path.join(path.dirname(source), "Renamed.flac"),
      mediaFile: {
        path: source,
        parsedInfo: { title: "x", mediaType: "music", rawFilename: path.basename(source) },
        matchedMetadata: createTrack({ id: "rec-1", title: "Packaged Title", artist: createArtist({ id: "a", name: "Packaged Artist" }) }),
      },
    }),
  ];
  await session.execute(ops);
  await session.saveHistory(ops);
  if (ops[0]!.metadataWrites?.tags?.status !== "written") throw new Error("tags were not written");
}

const override = process.env.TIDYTITLES_PACKAGED_APP;
const macDir = process.arch === "x64" ? "mac" : `mac-${process.arch}`;
const EXECUTABLE =
  override ?? path.join(APP_DIR, "release", macDir, "TidyTitles.app", "Contents", "MacOS", "TidyTitles");

let app: ElectronApplication | undefined;
let tmp: string | undefined;
afterAll(() => cleanup(app, tmp));

describe.skipIf(override === undefined && !existsSync(EXECUTABLE))("packaged app", () => {
  it("starts and runs core inside the package", async () => {
    if (!existsSync(EXECUTABLE)) throw new Error("TIDYTITLES_PACKAGED_APP not found: " + EXECUTABLE);
    tmp = await mkdtemp(path.join(os.tmpdir(), "tidytitles-packaged-"));
    const userData = path.join(tmp, "electron-user-data");
    const media = path.join(tmp, "media");
    await mkdir(userData);
    await mkdir(media, { recursive: true });
    const configDir = await createConfig(
      tmp,
      '[templates]\nmusic = "{artist} - {title}"\n\n[api]\ntmdb_api_key = "packaged-test-not-a-key"\n\n[behavior]\nconflict_resolution = "auto_version"\n',
    );
    await copyFile(path.join(AUDIO_FIXTURES, "tagged.mp3"), path.join(media, "track01.mp3"));

    app = await _electron.launch({
      executablePath: EXECUTABLE,
      args: [`--user-data-dir=${userData}`],
      colorScheme: null,
      // No update checks: a test never contacts the network.
      env: { ...process.env, TIDYTITLES_CONFIG_DIR: configDir, TIDYTITLES_DISABLE_UPDATES: "1", ELECTRON_RUN_AS_NODE: "" },
    });
    const page = await app.firstWindow();
    await page.waitForSelector(".app:not(.app-loading)");
    expect(await app.evaluate(({ app: a }) => [a.isPackaged, a.getName()])).toEqual([true, "TidyTitles"]);

    const profile = await app.evaluate(({ app }) => app.getPath("userData"));
    expect(await realpath(profile)).toBe(await realpath(userData));

    const result = await page.evaluate(async (dir) => {
      const api = window.tidytitles;
      const settings = await api.getSettings();
      await api.setOptions({ provider: "tmdb", mediaType: "music" });
      await api.addPaths([dir]);
      const fetched = await api.fetch();
      const state = await api.getState();
      return { settings, fetched, state };
    }, media);

    // smol-toml + zod: values from config.toml.
    expect(result.settings.loadError).toBeNull();
    expect(result.settings.settings.conflictResolution).toBe("auto_version");
    expect(result.settings.settings.api.tmdbApiKey).toBe("packaged-test-not-a-key");
    // Template engine.
    expect(result.settings.preview.music.preview).toBe("Pink Floyd - Comfortably Numb.flac");
    // music-metadata read the ID3 tags.
    expect(result.fetched.kind).toBe("done");
    const op = result.state.operations![0]!;
    expect(op.mediaFile.parsedMusicInfo).toMatchObject({ source: "tags", title: "Wrong Title", artist: "Somebody" });
    expect(op.destination.endsWith("Somebody - Wrong Title.mp3")).toBe(true);
    // The CLI bundle is packaged, so the menu item is enabled.
    const cliEnabled = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("installCli")?.enabled);
    expect(cliEnabled).toBe(true);
    // The bundled updater is wired up, and off because of TIDYTITLES_DISABLE_UPDATES.
    const updates = await page.evaluate(() => window.tidytitles.getUpdateState());
    expect(updates.capability).toEqual({ kind: "off", reason: "disabled" });
    const updatesItem = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("checkForUpdates")?.label);
    expect(updatesItem).toBe("Check for Updates…");

    // Tag writer in the main bundle: Undo restores the tags core wrote.
    const music = path.join(tmp, "music");
    await mkdir(music, { recursive: true });
    const song = path.join(music, "song.flac");
    await copyFile(FLAC, song);
    await taggedRename(configDir, song);
    const undone = await page.evaluate(() => window.tidytitles.undo());
    expect(undone).toMatchObject({ kind: "done", undone: 1 });
    expect(undone.kind === "done" && undone.items[0]!.tags).toEqual({ status: "restored" });
    expect((await readFile(song)).equals(await readFile(FLAC))).toBe(true);
    await app.close();
    app = undefined;

    // Tag writer in the packaged CLI bundle, run with the app's own executable.
    const cli =
      process.platform === "darwin"
        ? path.resolve(EXECUTABLE, "../../Resources/cli/tidytitles.mjs")
        : path.resolve(path.dirname(EXECUTABLE), "resources", "cli", "tidytitles.mjs");
    await taggedRename(configDir, song);
    execFileSync(EXECUTABLE, [cli, "undo", "-y", "--config-dir", configDir], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: "pipe",
    });
    expect((await readFile(song)).equals(await readFile(FLAC))).toBe(true);
  }, 60_000);
});
