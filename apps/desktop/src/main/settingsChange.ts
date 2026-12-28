/**
 * Which settings can change while the matches of a fetch stay valid.
 *
 * `REPLAN_SETTINGS` lists the settings that decide only how files are named,
 * where they go, and what is written next to them, never what is looked up.
 * After a change to these alone, the plan is made again from the matches it
 * already has. Every other setting needs a new fetch, including any setting
 * added later: `settingsChange.test.ts` fails until it is put in one group.
 */

import { isDeepStrictEqual } from "node:util";
import type { Settings } from "@tidytitles/core";

export const REPLAN_SETTINGS: ReadonlySet<string> = new Set([
  "templates.movie",
  "templates.tv",
  "templates.music",
  "associatedFiles.enabled",
  "associatedFiles.subtitles",
  "associatedFiles.nfo",
  "associatedFiles.images",
  "conflictResolution",
  "output.movie",
  "output.tv",
  "output.music",
  "output.transferMode",
  "coverArt.enabled",
  "coverArt.filename",
  "coverArt.musicFilename",
  "coverArt.overwrite",
  "coverArt.size",
  "writeMetadata.musicTags",
  "writeMetadata.nfo",
]);

/** Every single setting by its path, such as "templates.movie" (lists count as one). */
export function flattenSettings(value: object, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, child] of Object.entries(value)) {
    const name = prefix + key;
    if (typeof child === "object" && child !== null && !Array.isArray(child)) {
      for (const [k, v] of flattenSettings(child, `${name}.`)) out.set(k, v);
    } else {
      out.set(name, child);
    }
  }
  return out;
}

/** True when matches found with `before` can be named with `after` without a new lookup. */
export function keepsMatches(before: Settings, after: Settings): boolean {
  const a = flattenSettings(before);
  const b = flattenSettings(after);
  return [...new Set([...a.keys(), ...b.keys()])].every(
    (name) => REPLAN_SETTINGS.has(name) || isDeepStrictEqual(a.get(name), b.get(name)),
  );
}
