/** AppController: how often adding files asks the disk for real paths, and that links are still followed. */

import { realpathSync } from "node:fs";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) };
});

let h: Harness;
let root: string;
afterEach(async () => {
  await h?.cleanup();
});

async function setup(): Promise<void> {
  h = await createHarness();
  // The temp folder itself is behind a link on macOS.
  root = path.join(await realpath(h.dir), "library");
  await mkdir(root);
}

describe("AppController: real paths of listed files", () => {
  it("does not resolve listed files again when more are added", async () => {
    await setup();
    for (let i = 1; i <= 10; i++) await writeFile(path.join(root, `Movie ${i}.mkv`), "");
    await h.controller.addPaths([root]);
    await writeFile(path.join(root, "One More.mkv"), "");
    vi.mocked(realpathSync).mockClear();
    expect(await h.controller.addPaths([path.join(root, "One More.mkv")])).toEqual({ added: 1, total: 11 });
    // The scanner resolves the new file asynchronously and shares the result.
    expect(realpathSync).not.toHaveBeenCalled();
    expect(await h.controller.addPaths([root])).toEqual({ added: 0, total: 11 });
  });

  it.skipIf(process.platform === "win32")("refreshes a regular file replaced by a link when added again", async () => {
    await setup();
    const file = path.join(root, "File.mkv");
    const target = path.join(root, "Target.mkv");
    await writeFile(file, "");
    await writeFile(target, "");
    await h.controller.addPaths([file]);
    await rm(file);
    await symlink(target, file);
    expect(await h.controller.addPaths([file])).toEqual({ added: 0, total: 1 });
    expect(await h.controller.addPaths([target])).toEqual({ added: 0, total: 1 });
  });

  it.skipIf(process.platform === "win32")("notices that a listed link points elsewhere now", async () => {
    await setup();
    const [a, b, link] = ["A.mkv", "B.mkv", "Link.mkv"].map((n) => path.join(root, n)) as [string, string, string];
    await writeFile(a, "");
    await writeFile(b, "");
    await symlink(a, link);
    expect(await h.controller.addPaths([link])).toEqual({ added: 1, total: 1 });
    expect(await h.controller.addPaths([a])).toEqual({ added: 0, total: 1 });
    await rm(link);
    await symlink(b, link);
    vi.mocked(realpathSync).mockClear();
    expect(await h.controller.addPaths([b])).toEqual({ added: 0, total: 1 });
    expect(await h.controller.addPaths([a])).toEqual({ added: 1, total: 2 });
    expect(realpathSync).not.toHaveBeenCalled();
  });
});
