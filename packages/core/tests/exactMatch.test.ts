import { describe, expect, it, vi } from "vitest";
import { findExactMatch, normalizeTitle } from "../src/exactMatch";
import { createMovie, type Movie } from "../src/models";
import { createParser } from "../src/parser";
import { RenameService, type RenameServiceOptions, type SelectableOption } from "../src/renameService";
import { RenameSession } from "../src/session";
import { createDefaultSettings } from "../src/config";
import { FakeMovieProvider, FakeMusicParser, FakeTVProvider, breakingBad, breakingBadRemake, matrix, matrixReloaded, pilot } from "./fakes";

let nextId = 1;
const movie = (title: string, year: number, originalTitle = title): Movie =>
  createMovie({ id: nextId++, title, originalTitle, year });

/** The title of the movie `filename` would take from `movies`, if any. */
function picked(filename: string, ...movies: Movie[]): string | undefined {
  const index = findExactMatch(createParser().parse(filename), movies);
  return index === -1 ? undefined : `${movies[index]!.title} ${movies[index]!.year}`;
}

describe("normalizeTitle", () => {
  it("ignores case, accents, and punctuation, and reads & as and", () => {
    expect(normalizeTitle("AMÉLIE")).toBe("amelie");
    expect(normalizeTitle("Schindler’s List")).toBe(normalizeTitle("Schindlers.List"));
    expect(normalizeTitle("Fast & Furious")).toBe(normalizeTitle("fast and furious"));
    expect(normalizeTitle("Mission: Impossible - Fallout")).toBe("mission impossible fallout");
  });

  it("is no looser than that", () => {
    expect(normalizeTitle("The Matrix")).not.toBe(normalizeTitle("Matrix"));
    expect(normalizeTitle("Anne+")).not.toBe(normalizeTitle("Anne"));
    expect(normalizeTitle("Spider-Man")).not.toBe(normalizeTitle("Spiderman"));
    // A dakuten is part of the letter, not an accent.
    expect(normalizeTitle("ガ")).not.toBe(normalizeTitle("カ"));
  });
});

describe("findExactMatch", () => {
  it("takes the only movie with the file's title and year, wherever it is listed", () => {
    expect(picked("The.Matrix.1999.1080p.BluRay.x264-GRP.mkv", matrixReloaded, matrix)).toBe("The Matrix 1999");
    expect(picked("La Haine (1995).mkv", movie("Hate", 1995, "La Haine"), movie("La Haine 2", 1995))).toBe("Hate 1995");
    expect(picked("2012 (2009).mkv", movie("2012: Doomsday", 2009), movie("2012", 2009))).toBe("2012 2009");
    expect(picked("1984 (1984).mkv", movie("1984 Revisited", 1984), movie("1984", 1984))).toBe("1984 1984");
  });

  it("takes none when two movies fit, the year differs or is missing, or the title only starts the same", () => {
    expect(picked("Dune (2021).mkv", movie("Dune", 2021), movie("DUNE", 2021))).toBeUndefined();
    expect(picked("Dune (2020).mkv", movie("Dune", 2021), movie("Dune", 1984))).toBeUndefined();
    expect(picked("Dune.mkv", movie("Dune", 2021), movie("Dune", 1984))).toBeUndefined();
    expect(picked("Dune (2021).mkv", movie("Dune: Drifter", 2021), movie("The Dune", 2021))).toBeUndefined();
    expect(picked("Dune (2021).mkv", movie("Dune", 0), movie("Dunes", 2021))).toBeUndefined();
  });

  it("compares the whole name before the year, not only the parsed title", () => {
    // Parsed as "Dune" and "Mission Impossible".
    expect(picked("Dune.Part.Two.2024.2160p.mkv", movie("Dune", 2024), movie("Dune: Part Two", 2024))).toBe("Dune: Part Two 2024");
    expect(picked("Dune.Part.Two.2024.2160p.mkv", movie("Dune", 2024), movie("Dune 2", 2024))).toBeUndefined();
    expect(picked("Mission Impossible - Fallout (2018).mkv", movie("Mission Impossible", 2018), movie("Mission: Impossible - Fallout", 2018))).toBe("Mission: Impossible - Fallout 2018");
  });
});

describe("pickExactMatch", () => {
  const MATRIX = "/m/The.Matrix.1999.mkv";
  const setup = (options: RenameServiceOptions = {}) => {
    const ask = vi.fn((_options: SelectableOption[], _filename: string): number | undefined => 1);
    const service = new RenameService({
      musicParser: new FakeMusicParser(),
      movieProvider: new FakeMovieProvider({ "The Matrix": [matrix, matrixReloaded], Matrix: [matrix, matrixReloaded] }),
      tvProvider: new FakeTVProvider({ "Breaking Bad": [breakingBad, breakingBadRemake] }, { [breakingBad.id]: pilot() }),
      selectionCallback: ask,
      ...options,
    });
    const fetch = async (...paths: string[]) => service.fetchMetadata(await service.parseFiles(paths));
    return { ask, fetch };
  };

  it("asks by default", async () => {
    const { ask, fetch } = setup();
    const [file] = await fetch(MATRIX);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(file!.matchedMetadata).toMatchObject({ id: 604, verificationStatus: "manual_selection" });
  });

  it("takes the exact match without asking, marked as such, and asks about the rest", async () => {
    const { ask, fetch } = setup({ pickExactMatch: true });
    const [exact, noYear] = await fetch(MATRIX, "/m/Matrix.mkv");
    expect(exact!.matchedMetadata).toMatchObject({ id: 603, verificationStatus: "exact_match" });
    expect(exact!.selectionSkipped).toBeUndefined();
    expect(ask.mock.calls.map((call) => call[1])).toEqual(["Matrix.mkv"]);
    expect(noYear!.matchedMetadata).toMatchObject({ id: 604, verificationStatus: "manual_selection" });
  });

  it("keeps the user's earlier answer to the same question, a skip included", async () => {
    const chosen = setup({ pickExactMatch: true });
    const [, second] = await chosen.fetch("/m/Matrix.mkv", MATRIX);
    expect(chosen.ask).toHaveBeenCalledTimes(1);
    expect(second!.matchedMetadata).toMatchObject({ id: 604, verificationStatus: "manual_selection" });

    const skipped = setup({ pickExactMatch: true, selectionCallback: () => undefined });
    const files = await skipped.fetch("/m/Matrix.mkv", MATRIX);
    expect(files.map((f) => [f.selectionSkipped, f.matchedMetadata])).toEqual([[true, undefined], [true, undefined]]);
  });

  it("still asks about TV shows with a year", async () => {
    const { ask, fetch } = setup({ pickExactMatch: true });
    await fetch("/m/Breaking Bad (2008) - S01E01.mkv");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("is not turned on by the setting alone: the front end must pass it", async () => {
    const defaults = createDefaultSettings();
    const settings = { ...defaults, metadata: { ...defaults.metadata, pickExactMatch: true } };
    const session = new RenameSession(settings, { requireApiKeys: false });
    expect(session.service.pickExactMatch).toBe(false);
    expect(new RenameSession(settings, { requireApiKeys: false, pickExactMatch: true }).service.pickExactMatch).toBe(true);
  });
});
