/**
 * Renames on a real exFAT volume under Windows. A small virtual disk is made
 * with diskpart in a temporary folder and mounted there, without a drive
 * letter. Skipped elsewhere, and when the disk cannot be made (diskpart needs
 * administrator rights). Every diskpart script selects only that disk by its
 * file, and diskpart stops at the first command that fails.
 */

import { execFileSync } from "node:child_process";
import { linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRenameOperation } from "../src/models";
import { FileRenamer } from "../src/renamer";
import { verifyWindowsCaseRename } from "../src/windowsCaseRename";

describe.skipIf(process.platform !== "win32")("exFAT on Windows", () => {
  let dir = "";
  /** Where the volume is mounted, and the folder on it that the tests use. */
  let mount = "";
  let volume = "";
  let unavailable: string | undefined;

  const disk = () => path.join(dir, "exfat.vhd");
  const diskpart = (...commands: string[]) => {
    const script = path.join(dir, "diskpart.txt");
    writeFileSync(script, commands.join("\r\n"));
    execFileSync("diskpart", ["/s", script], { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
  };
  const p = (name: string) => path.join(volume, name);
  const files = () => readdirSync(volume).filter((n) => n.endsWith(".mkv")).sort();
  const op = (source: string, destination: string) =>
    createRenameOperation({
      source,
      destination,
      mediaFile: { path: source, parsedInfo: { title: "x", mediaType: "movie", rawFilename: path.basename(source) } },
    });

  beforeAll(() => {
    dir = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "tidytitles-exfat-"));
    mount = path.join(dir, "mount");
    mkdirSync(mount);
    try {
      diskpart(
        `create vdisk file="${disk()}" maximum=64 type=expandable`,
        `select vdisk file="${disk()}"`,
        "attach vdisk",
        "create partition primary",
        "format fs=exfat label=TTTEST quick",
        `assign mount="${mount}"`,
      );
    } catch (error) {
      const { stdout, message } = error as { stdout?: string; message: string };
      unavailable = `No exFAT test disk: ${stdout || message}`;
      console.warn(unavailable);
      return;
    }
    // Not the root: Windows answers "not found" when asked to list an empty one.
    volume = path.join(mount, "media");
    mkdirSync(volume);
  }, 120_000);

  afterAll(() => {
    for (const cleanUp of [
      () => execFileSync("mountvol", [mount, "/D"], { stdio: "pipe" }),
      () => diskpart(`select vdisk file="${disk()}"`, "detach vdisk"),
      () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    ]) {
      try {
        cleanUp();
      } catch (error) {
        if (!unavailable) console.warn("exFAT cleanup:", (error as Error).message);
      }
    }
  }, 120_000);

  beforeEach(({ skip }) => {
    if (unavailable) skip(unavailable);
    for (const n of files()) rmSync(p(n));
  });

  it("is a volume without hard links", () => {
    writeFileSync(p("a.mkv"), "DATA");
    let code: string | undefined;
    try {
      linkSync(p("a.mkv"), p("b.mkv"));
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    writeFileSync(p("empty.mkv"), "");
    const id = (n: string) => {
      const s = lstatSync(p(n), { bigint: true });
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
    };
    console.log(`exFAT on Windows: link ${code}, file ${id("a.mkv")}, empty file ${id("empty.mkv")}`);
    expect(code).toBeDefined();
  });

  it("renames 20 files, refuses taken names, and undoes the renames", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, "0")}`);
    for (const n of names) writeFileSync(p(`${n}.mkv`), n);
    const ops = names.map((n) => op(p(`${n}.mkv`), p(`new ${n}.mkv`)));
    const renamer = new FileRenamer();
    await renamer.execute(ops);
    expect(ops.map((o) => o.errorMessage ?? o.status)).toEqual(names.map(() => "completed"));
    expect(files()).toEqual(names.map((n) => `new ${n}.mkv`));
    await expect(renamer.rename(p("new f00.mkv"), p("new f01.mkv"))).rejects.toThrow(/already exists/);
    await renamer.undo(ops);
    expect(ops.map((o) => o.errorMessage ?? o.status)).toEqual(names.map(() => "pending"));
    expect(names.map((n) => readFileSync(p(`${n}.mkv`), "utf8"))).toEqual(names);
    expect(files()).toHaveLength(20);
  });

  it("changes only the letter case, and moves an empty file", async () => {
    writeFileSync(p("abc.mkv"), "DATA");
    writeFileSync(p("empty.mkv"), "");
    await new FileRenamer().rename(p("abc.mkv"), p("ABC.mkv"));
    await new FileRenamer().rename(p("empty.mkv"), p("moved.mkv"));
    expect(files()).toEqual(["ABC.mkv", "moved.mkv"]);
    expect(readFileSync(p("ABC.mkv"), "utf8")).toBe("DATA");
  });

  it("changes case and undoes it without room for a second copy", async () => {
    const name = "film $1 & 'trailer' [HD].mkv";
    const upper = "Film $1 & 'trailer' [HD].mkv";
    const data = Buffer.alloc(36 * 1024 * 1024, 0x61);
    writeFileSync(p(name), data);
    const ops = [op(p(name), p(upper))];
    const renamer = new FileRenamer();
    await renamer.execute(ops);
    expect(ops[0]!.errorMessage ?? ops[0]!.status).toBe("completed");
    expect(files()).toEqual([upper]);
    await renamer.undo(ops);
    expect(ops[0]!.errorMessage ?? ops[0]!.status).toBe("pending");
    expect(files()).toEqual([name]);
    expect(readFileSync(p(name)).equals(data)).toBe(true);
  }, 30_000);

  it("restores the original if a competing file blocks the Windows retry", async () => {
    writeFileSync(p("source.mkv"), "original");
    writeFileSync(p("taken.mkv"), "other");
    await expect(verifyWindowsCaseRename(p("source.mkv"), p("Taken.mkv"))).rejects.toThrow(/could not change/);
    expect(files()).toEqual(["source.mkv", "taken.mkv"]);
    expect(readFileSync(p("source.mkv"), "utf8")).toBe("original");
    expect(readFileSync(p("taken.mkv"), "utf8")).toBe("other");
  });

  it("moves a file from another volume and back", async () => {
    const source = path.join(dir, "other.mkv");
    writeFileSync(source, "DATA");
    const ops = [op(source, p("arrived.mkv"))];
    const renamer = new FileRenamer();
    await renamer.execute(ops);
    expect(ops[0]!.errorMessage ?? ops[0]!.status).toBe("completed");
    expect(readFileSync(p("arrived.mkv"), "utf8")).toBe("DATA");
    await renamer.undo(ops);
    expect(readFileSync(source, "utf8")).toBe("DATA");
    expect(files()).toEqual([]);
  });
});
