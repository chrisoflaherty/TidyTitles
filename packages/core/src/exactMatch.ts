/**
 * The one search result a movie file names exactly, for the desktop
 * setting `[metadata] pick_exact_match`.
 */

import type { Movie, ParsedInfo } from "./models";

/**
 * A title for an exact comparison: case, accents on Latin letters, and
 * punctuation do not count, and "&" is "and". Nothing looser: other symbols
 * ("+", "$"), other scripts' marks, and the words themselves must be equal.
 */
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFD")
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’‘ʼ`´]/gu, "")
    .replace(/&/gu, " and ")
    .replace(/[\p{P}\s]+/gu, " ")
    .trim();
}

/**
 * Everything the filename says before its year. The parsed title is not
 * enough: it leaves out what guessit takes for something else ("Dune Part
 * Two (2024)" and "Mission Impossible - Fallout (2018)" are parsed as "Dune"
 * and "Mission Impossible"), and another movie may have that shorter title.
 */
function nameBeforeYear(parsed: ParsedInfo): string {
  const years = [...parsed.rawFilename.matchAll(new RegExp(`(?<!\\d)${parsed.year}(?!\\d)`, "g"))];
  return parsed.rawFilename.slice(0, years.at(-1)?.index ?? 0);
}

/**
 * Index of the only movie with the file's title (or original title) and
 * year, or -1 when the file has no year, or none or several movies fit.
 */
export function findExactMatch(parsed: ParsedInfo, movies: readonly Movie[]): number {
  if (!parsed.year) return -1;
  const name = normalizeTitle(nameBeforeYear(parsed));
  if (name === "") return -1;
  const fits = (movie: Movie): boolean =>
    movie.year === parsed.year &&
    (normalizeTitle(movie.title) === name || normalizeTitle(movie.originalTitle) === name);
  const first = movies.findIndex(fits);
  return first !== -1 && !movies.slice(first + 1).some(fits) ? first : -1;
}
