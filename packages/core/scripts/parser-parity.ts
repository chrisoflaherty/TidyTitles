/**
 * Parser parity check: runs Python guessit (through guessit-dump.py) and the
 * TypeScript GuessItParser over scripts/parser-corpus.txt and reports
 * per-field agreement plus every disagreement.
 *
 * Usage (from packages/core):
 *   npx tsx scripts/parser-parity.ts [--corpus FILE] [--fields a,b] [--json OUT]
 *
 * Requires python3 with guessit installed.
 * --json writes the guessit results to OUT for building test fixtures.
 *
 * scripts/parser-corpus-release.txt adds names rich in edition, audio, and
 * HDR tags: run it with --corpus to check those fields more thoroughly.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GuessItParser } from "../src/parser";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return value;
};

const corpusPath = argValue("--corpus") ?? path.join(here, "parser-corpus.txt");
const jsonOut = argValue("--json");

const FIELDS = [
  "mediaType",
  "title",
  "year",
  "season",
  "episode",
  "episodeTitle",
  "quality",
  "source",
  "codec",
  "group",
  "edition",
  "audioCodec",
  "audioChannels",
  "hdr",
  "episodes",
  "airDate",
] as const;
type Field = (typeof FIELDS)[number];
const KEY_FIELDS: readonly Field[] = ["mediaType", "title", "year", "season", "episode"];

const requested = argValue("--fields")?.split(",").map((field) => field.trim());
const fields = new Set(requested ?? FIELDS);
for (const field of fields) {
  if (!FIELDS.some((known) => known === field)) throw new Error(`Unknown field: ${field}`);
}

const names = readFileSync(corpusPath, "utf8")
  .split("\n")
  .map((line) => line.replace(/\r$/, ""))
  .filter((line) => line.trim() && !line.startsWith("#"));

const output = execFileSync("python3", [path.join(here, "guessit-dump.py")], {
  input: names.join("\n") + "\n",
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const expected = output
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);

if (expected.length !== names.length) {
  throw new Error(`guessit returned ${expected.length} rows for ${names.length} names`);
}

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify(expected, null, 2) + "\n");
}

const parser = new GuessItParser();
const agree: Record<string, number> = {};
const disagreements: string[] = [];
let allKeyAgree = 0;
const fmt = (v: unknown): string => (v === undefined || v === null ? "-" : JSON.stringify(v));

names.forEach((name, i) => {
  const py = expected[i]!;
  const ts = parser.parse(name);
  const diffs: string[] = [];
  let keyOk = true;
  for (const field of FIELDS) {
    const a = py[field] ?? undefined;
    const b = ts[field];
    if (a === b || (Array.isArray(a) && JSON.stringify(a) === JSON.stringify(b))) {
      agree[field] = (agree[field] ?? 0) + 1;
    } else {
      if (fields.has(field)) diffs.push(`    ${field.padEnd(13)} guessit=${fmt(a)}  ts=${fmt(b)}`);
      if (KEY_FIELDS.includes(field)) keyOk = false;
    }
  }
  if (keyOk) allKeyAgree++;
  if (diffs.length) disagreements.push(`  ${name}\n${diffs.join("\n")}`);
});

const total = names.length;
const pct = (count: number): string => `${((100 * count) / total).toFixed(1)}%`;

console.log(`Disagreements (${disagreements.length} filenames):`);
console.log(disagreements.join("\n") || "  none");
console.log("");
console.log(`Per-field agreement over ${total} filenames:`);
for (const field of fields) {
  const count = agree[field] ?? 0;
  console.log(`  ${field.padEnd(13)} ${String(count).padStart(4)}/${total}  ${pct(count)}`);
}
console.log(
  `  ${"key fields".padEnd(13)} ${String(allKeyAgree).padStart(4)}/${total}  ${pct(allKeyAgree)}  (mediaType, title, year, season, episode all agree)`,
);
