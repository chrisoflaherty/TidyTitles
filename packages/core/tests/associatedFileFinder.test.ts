import { existsSync, stat } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssociatedFileFinder, coarseNameKey } from "../src/associatedFileFinder";
import { findAssociatedFiles, getExtensionsFromSettings } from "../src/associatedFiles";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, stat: vi.fn(fs.stat) };
});

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, access: vi.fn(fs.access) };
});

let dir: string;
/** Whether `finder` calls `p` free for a file from another folder. */
const freeIn = (finder: AssociatedFileFinder) => (p: string) => finder.surelyFree(p, path.join(dir, "..", "source.mkv"));
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-finder-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NAMES = [
  "Movie.mkv", "Movie.srt", "Movie.en.srt", "Movie.forced.en.srt", "Movie.EN.SUB", "Movie.nfo", "Movie.jpg",
  "Movie.en.txt", "Movie 2.mkv", "Movie 2.srt", "Movie..srt", "Movie.", "Movie.2001.mkv", "Movie.2001.en.srt",
  "Movie.2001.1080p.mkv", ".hidden.srt", "Amélie.mkv", "Amélie.fr.srt", "a.mkv", "a.b.srt", "a-b.srt", "Z.mkv",
  "Movie-poster.jpg", "Movie.mkv.srt",
];

describe("AssociatedFileFinder", () => {
  it("ignores directories with plain and dotted sidecar names in both discovery paths", async () => {
    const media = path.join(dir, "Movie.mkv");
    const subtitle = path.join(dir, "Movie.fr.srt");
    await writeFile(media, "");
    await writeFile(subtitle, "");
    await mkdir(path.join(dir, "Movie.srt"));
    await mkdir(path.join(dir, "Movie.en.nfo"));

    const expected = [{ path: subtitle, fileType: "subtitle" }];
    expect(await findAssociatedFiles(media)).toEqual(expected);
    expect(await new AssociatedFileFinder().find(media, getExtensionsFromSettings())).toEqual(expected);
  });

  it("finds exactly what findAssociatedFiles finds, in the same order", async () => {
    for (const name of NAMES) await writeFile(path.join(dir, name), "");
    const finder = new AssociatedFileFinder();
    for (const settings of [
      { includeSubtitles: true, includeNfo: true, includeImages: true },
      { includeSubtitles: true, includeNfo: false, includeImages: false },
    ]) {
      const extensions = getExtensionsFromSettings(settings);
      for (const name of NAMES.filter((n) => n.endsWith(".mkv"))) {
        const media = path.join(dir, name);
        expect(await finder.find(media, extensions), name).toEqual(await findAssociatedFiles(media, extensions));
      }
    }
  });

  it("asks the disk only about names that may be in the folder", async () => {
    for (let i = 1; i <= 20; i++) await writeFile(path.join(dir, `Movie ${i}.mkv`), "");
    await writeFile(path.join(dir, "Movie 7.srt"), "");
    await writeFile(path.join(dir, "Movie 8.en.srt"), "");
    const finder = new AssociatedFileFinder();
    vi.mocked(stat).mockClear();
    const found: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const files = await finder.find(path.join(dir, `Movie ${i}.mkv`), getExtensionsFromSettings());
      found.push(...files.map((f) => path.basename(f.path)));
    }
    expect(found).toEqual(["Movie 7.srt", "Movie 8.en.srt"]);
    expect(stat).toHaveBeenCalledTimes(2);
  });

  it("follows the filesystem's own rules for case, Unicode form, and links", async () => {
    const names = [
      "The Matrix.mkv", "the matrix.SRT", "Am\u00e9lie.mkv", "AME\u0301LIE.nfo", "\u212Aelvin.mkv", "kelvin.srt",
      "Stra\u00dfe.mkv", "STRASSE.srt", "\u6620\u753b.mkv", "\u5225.srt", "\ud55c\uae00.mkv", "\ud55c\uae00.srt".normalize("NFD"),
      "Zero\u200dw.mkv", "Zerow.srt", "Linked.mkv", "Broken.mkv",
    ];
    for (const name of names) await writeFile(path.join(dir, name), "");
    if (process.platform !== "win32") {
      await symlink("kelvin.srt", path.join(dir, "Linked.srt"));
      await symlink("missing", path.join(dir, "Broken.srt"));
    }
    const finder = new AssociatedFileFinder();
    for (const name of names.filter((n) => n.endsWith(".mkv"))) {
      const media = path.join(dir, name);
      const extensions = getExtensionsFromSettings();
      expect(await finder.find(media, extensions), name).toEqual(await findAssociatedFiles(media, extensions));
    }
  });

  it("asks about every extension when the listing cannot rule a name out", async () => {
    await writeFile(path.join(dir, "MOVIE~1.mkv"), "");
    const extensions = getExtensionsFromSettings();
    vi.mocked(stat).mockClear();
    // A short name is never listed; a folder that cannot be listed says nothing.
    await new AssociatedFileFinder().find(path.join(dir, "MOVIE~1.mkv"), extensions);
    expect(stat).toHaveBeenCalledTimes(extensions.size);
    vi.mocked(stat).mockClear();
    await new AssociatedFileFinder().find(path.join(dir, "missing", "x.mkv"), extensions);
    expect(stat).toHaveBeenCalledTimes(extensions.size);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("fails as findAssociatedFiles does in a folder it may not enter", async () => {
    const media = path.join(dir, "Movie.mkv");
    await writeFile(media, "");
    await chmod(dir, 0o400);
    try {
      await expect(findAssociatedFiles(media)).rejects.toMatchObject({ code: "EACCES" });
      await expect(new AssociatedFileFinder().find(media, getExtensionsFromSettings())).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("asks for access to a folder only when its mode leaves it open", async () => {
    const find = () => new AssociatedFileFinder().find(path.join(dir, "Movie.mkv"), getExtensionsFromSettings());
    vi.mocked(access).mockClear();
    await find();
    expect(access).not.toHaveBeenCalled();
    await chmod(dir, 0o600);
    await find().catch(() => undefined);
    await chmod(dir, 0o700);
    expect(access).toHaveBeenCalledTimes(1);
  });

  it("gives names that differ only in case or Unicode form the same key", () => {
    for (const [a, b] of [
      ["MOVIE.SRT", "movie.srt"], ["\u00e9.srt", "E\u0301.srt"], ["\u212a", "k"], ["\u017f", "S"], ["\u00df", "SS"], ["\u1e9e", "\u00df"],
      ["\ufb01ne", "FINE"], ["\u0130", "i"], ["a\u200db", "ab"], ["\u10a0", "\u10d0"],
    ] as const) {
      expect(coarseNameKey(a), a).toBe(coarseNameKey(b));
    }
    expect(coarseNameKey("Movie 1.srt")).not.toBe(coarseNameKey("Movie 2.srt"));
  });

  it("returns nothing for a folder that does not exist", async () => {
    const extensions = getExtensionsFromSettings({ includeSubtitles: true, includeNfo: true, includeImages: true });
    await expect(new AssociatedFileFinder().find(path.join(dir, "missing", "x.mkv"), extensions)).resolves.toEqual([]);
  });

  it("calls a name surely free only when the disk has nothing there", async () => {
    const names = [
      "The Matrix.mkv", "Am\u00e9lie.mkv", "\u212Aelvin.mkv", "Stra\u00dfe.mkv", "\ud55c\uae00.mkv", "Zero\u200dw.mkv", "Trailing.mkv", "a:b.mkv",
    ].filter((name) => process.platform !== "win32" || !name.includes(":"));
    for (const name of names) await writeFile(path.join(dir, name), "");
    await mkdir(path.join(dir, "Folder.mkv"));
    // Windows makes links only with extra rights.
    const links = process.platform === "win32" ? [] : ["Broken.mkv"];
    for (const name of links) await symlink("missing", path.join(dir, name));
    const finder = new AssociatedFileFinder();
    const free = freeIn(finder);
    await finder.find(path.join(dir, "The Matrix.mkv"), getExtensionsFromSettings());

    const spellings = (n: string) => [n, n.toUpperCase(), n.toLowerCase(), n.normalize("NFD"), n.normalize("NFC")];
    for (const name of [...names, "Folder.mkv", ...links, "Zerow.mkv", "STRASSE.mkv"].flatMap(spellings)) {
      expect(await free(path.join(dir, name)), name).toBe(false);
    }
    for (const name of ["The Matrix (1).mkv", "The Matrix.srt", "Other.mkv"]) {
      expect(await free(path.join(dir, name)), name).toBe(true);
      expect(existsSync(path.join(dir, name)), name).toBe(false);
    }
  });

  it("leaves names a listing says nothing about to the disk", async () => {
    await writeFile(path.join(dir, "Movie.mkv"), "");
    const finder = new AssociatedFileFinder();
    const free = freeIn(finder);
    // Not listed yet, so nothing is known, and nothing is listed to find out.
    expect(await free(path.join(dir, "Other.mkv"))).toBe(false);
    await finder.find(path.join(dir, "Movie.mkv"), getExtensionsFromSettings());
    expect(await free(path.join(dir, "Other.mkv"))).toBe(true);
    for (const name of ["OTHER~1.MKV", "O1B2C~X.MKV", ".zfs", "Other.mkv.", "Other.mkv ", "Other.mkv:stream", "NUL.mkv", "com1.mkv", "aux"]) {
      expect(await free(path.join(dir, name)), name).toBe(false);
    }
    // The same folder by another path, a folder below it, and one that cannot be listed.
    expect(await free(path.join(dir, "Sub", "Other.mkv"))).toBe(false);
    if (process.platform !== "win32") {
      await symlink(dir, path.join(dir, "link"));
      expect(await free(path.join(dir, "link", "Other.mkv"))).toBe(false);
    }
    await finder.find(path.join(dir, "missing", "Movie.mkv"), getExtensionsFromSettings());
    expect(await free(path.join(dir, "missing", "Other.mkv"))).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("knows nothing about a folder it may list but not enter", async () => {
    const finder = new AssociatedFileFinder();
    const free = freeIn(finder);
    await chmod(dir, 0o400);
    try {
      await finder.find(path.join(dir, "Movie.mkv"), new Set());
      expect(await free(path.join(dir, "Other.mkv"))).toBe(false);
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it("lists the folder of the renamed files after some questions, but never an output folder", async () => {
    await writeFile(path.join(dir, "Movie.mkv"), "");
    const finder = new AssociatedFileFinder();
    const own = path.join(dir, "Movie.mkv");
    const answers: boolean[] = [];
    for (let i = 0; i < 10; i++) answers.push(await finder.surelyFree(path.join(dir, `Other ${i}.mkv`), own));
    expect(answers).toEqual([...Array<boolean>(8).fill(false), true, true]);
    expect(await finder.surelyFree(own, own)).toBe(false);

    const output = freeIn(new AssociatedFileFinder());
    for (let i = 0; i < 20; i++) expect(await output(path.join(dir, `Other ${i}.mkv`))).toBe(false);
  });
});
