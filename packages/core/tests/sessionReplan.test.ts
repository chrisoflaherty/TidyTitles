/** RenameSession.replan: the same matches under other settings. */

import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultSettings, type Settings } from "../src/config";
import { OutputFolderError } from "../src/output";
import { RenameSession } from "../src/session";
import { FakeMovieProvider, FakeMusicParser, completeTags, matrix, matrixReloaded, touch } from "./fakes";

let dir: string;
let provider: FakeMovieProvider;
let questions: number;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tidytitles-replan-"));
  provider = new FakeMovieProvider({ "The Matrix": [matrix, matrixReloaded] });
  questions = 0;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function session(change: (s: Settings) => void = () => undefined) {
  const settings = createDefaultSettings();
  change(settings);
  return new RenameSession(settings, {
    requireApiKeys: false,
    providers: { movieProvider: provider },
    musicParser: new FakeMusicParser({ "song.mp3": completeTags }),
    selectionCallback: () => {
      questions += 1;
      return 1;
    },
  });
}

describe("RenameSession.replan", () => {
  it("uses the new templates and the earlier answers, looking nothing up", async () => {
    const file = await touch(dir, "The.Matrix.1999.mkv");
    const before = await session().plan([file]);
    const searches = provider.calls.length;
    const after = await session((s) => (s.templates.movie = "{title}")).replan(before);
    expect(after!.map((op) => path.basename(op.destination))).toEqual(["The Matrix Reloaded.mkv"]);
    expect([provider.calls.length, questions]).toEqual([searches, 1]);
    // The earlier plan is left as it was.
    expect(path.basename(before[0]!.destination)).toBe("The Matrix Reloaded (2003).mkv");
  });

  it("checks the output folders as plan does", async () => {
    const file = await touch(dir, "The.Matrix.1999.mkv");
    const before = await session().plan([file]);
    await expect(session((s) => (s.output.movie = path.join(dir, "gone"))).replan(before)).rejects.toThrow(OutputFolderError);
  });

  it("wants a new plan when a music file was edited, even with its old modification time", async () => {
    const file = path.join(dir, "song.mp3");
    await writeFile(file, "one");
    const { atime, mtime } = await stat(file);
    const before = await session().plan([file]);
    expect(await session().replan(before)).toHaveLength(1);
    await writeFile(file, "two");
    await utimes(file, atime, mtime);
    expect(await session().replan(before)).toBeUndefined();
  });
});
