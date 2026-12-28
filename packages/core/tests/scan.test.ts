/** Scanning reads several folders at once, with the result and errors of a one-at-a-time scan. */

import * as nodeFs from "node:fs";
import * as fsp from "node:fs/promises";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectMediaFiles, collectMediaFilesWithRealPaths } from "../src/scan";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, realpath: vi.fn(fs.realpath), realpathSync: vi.fn(fs.realpathSync) };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

const readdir = vi.mocked(fsp.readdir);
const listFolder = readdir.getMockImplementation()! as (...args: unknown[]) => Promise<never>;
/** Do something around every folder listing. */
const aroundListing = (around: (dir: string, list: () => Promise<never>) => Promise<never>) =>
  readdir.mockImplementation(((...args: unknown[]) =>
    around(String(args[0]), () => listFolder(...args))) as unknown as typeof fsp.readdir);

let root: string;
beforeEach(async () => {
  // The temp folder itself is behind a link on macOS.
  root = await fsp.realpath(await mkdtemp(path.join(os.tmpdir(), "tt-scan-")));
  readdir.mockImplementation(listFolder as unknown as typeof fsp.readdir);
  vi.clearAllMocks();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function touch(...parts: string[]): Promise<string> {
  const file = path.join(root, ...parts);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
  return file;
}

describe("collectMediaFiles: disk use", () => {
  it("resolves the scanned folder, not every file, and never blocks the thread", async () => {
    const files: string[] = [];
    for (let i = 10; i < 30; i++) files.push(await touch(`Movie ${i}`, "a.mkv"));
    expect(await collectMediaFiles([root], { recursive: true })).toEqual(files);
    expect(nodeFs.realpath).toHaveBeenCalledTimes(1);
    expect(nodeFs.realpathSync).not.toHaveBeenCalled();
  });

  it("lists two folders at once, leaving file threads for the rest of the app", async () => {
    for (let i = 10; i < 30; i++) await touch(`Movie ${i}`, "a.mkv");
    let active = 0;
    let most = 0;
    aroundListing(async (_dir, list) => {
      most = Math.max(most, ++active);
      try {
        return await list();
      } finally {
        active -= 1;
      }
    });
    await collectMediaFiles([root, path.join(root, "Movie 10")], { recursive: true });
    expect(most).toBe(2);
  });

  it("asks nothing more once the scan has failed", async () => {
    for (let i = 10; i < 60; i++) await touch(`Movie ${i}`, "a.mkv");
    aroundListing((dir, list) => (dir === root ? list() : Promise.reject(new Error("gone"))));
    await expect(collectMediaFiles([root], { recursive: true })).rejects.toThrow("gone");
    const asked = readdir.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readdir.mock.calls.length).toBe(asked);
    expect(asked).toBeLessThan(15);
  });
});

describe("collectMediaFiles: same result as one folder at a time", () => {
  it("names the first unreadable folder, whichever fails first", async () => {
    for (const name of ["a", "b", "c"]) await touch(name, "x.mkv");
    const order = (await fsp.readdir(root)).map((name) => path.join(root, name));
    aroundListing(async (dir, list) => {
      const at = order.indexOf(dir);
      if (at < 0) return list();
      await new Promise((resolve) => setTimeout(resolve, (order.length - at) * 10));
      throw new Error(dir);
    });
    await expect(collectMediaFiles([root], { recursive: true })).rejects.toThrow(order[0]);
  });

  it("keeps a file that vanishes during the scan", async () => {
    const files = [await touch("a", "a.mkv"), await touch("b", "b.mkv")];
    aroundListing(async (dir, list) => {
      const entries = await list();
      if (dir === path.join(root, "a")) await rm(files[0]!);
      return entries;
    });
    expect(await collectMediaFiles([root], { recursive: true })).toEqual(files);
  });

  it.skipIf(process.platform === "win32")("resolves each file if the folder lookup fails", async () => {
    const file = await touch("library", "Movie.mkv");
    const alias = path.join(root, "alias");
    await symlink(path.dirname(file), alias);
    vi.mocked(nodeFs.realpath).mockImplementationOnce((_file, callback) => {
      (callback as (err: Error) => void)(new Error("temporary failure"));
    });
    expect(await collectMediaFilesWithRealPaths([alias])).toEqual([
      { path: path.join(alias, "Movie.mkv"), realPath: file },
    ]);
  });

  it.skipIf(process.platform === "win32")("keeps the first of the names that lead to one file", async () => {
    const file = await touch("lib", "a.mkv");
    const link = path.join(root, "lib", "0.mkv");
    await symlink(file, link);
    await symlink(path.join(root, "nowhere"), path.join(root, "lib", "broken.mkv"));
    const linked = path.join(root, "linked");
    await symlink(path.join(root, "lib"), linked);
    expect(await collectMediaFiles([root], { recursive: true })).toEqual([link]);
    expect(await collectMediaFiles([file, root], { recursive: true })).toEqual([file]);
    expect(await collectMediaFiles([linked, path.join(root, "lib")])).toEqual([path.join(linked, "0.mkv")]);
    expect(await collectMediaFilesWithRealPaths([linked])).toEqual([
      { path: path.join(linked, "0.mkv"), realPath: file },
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("fails on an unreadable folder", async () => {
    await touch("a.mkv");
    const locked = path.join(root, "locked");
    await mkdir(locked);
    await chmod(locked, 0);
    await expect(collectMediaFiles([root], { recursive: true })).rejects.toMatchObject({ code: "EACCES", path: locked });
    await chmod(locked, 0o755);
  });
});
