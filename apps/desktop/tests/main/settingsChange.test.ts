import { createDefaultSettings, type Settings } from "@tidytitles/core";
import { describe, expect, it } from "vitest";
import { REPLAN_SETTINGS, flattenSettings, keepsMatches } from "../../src/main/settingsChange";

/** Settings after which the matches are dropped and a new fetch is needed. */
const FETCH_SETTINGS = [
  "api.tmdbApiKey",
  "api.tvdbApiKey",
  "api.tvdbPin",
  "movieProvider",
  "tvProvider",
  "musicProvider",
  "tv.episodeOrder",
  "metadata.language",
  "metadata.pickExactMatch",
  // Not lookups, but not about names or places either: these stay as they were.
  "dryRun",
  "overwrite",
  "previewBeforeRename",
  "history.maxEntries",
  "watch.enabled",
  "watch.folders",
  "watch.recursive",
  "watch.mode",
  "watch.settleSeconds",
];

/** The default settings with the setting at `name` changed. */
function changed(name: string): Settings {
  const settings = createDefaultSettings();
  const keys = name.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce((o, k) => o[k] as Record<string, unknown>, settings as unknown as Record<string, unknown>);
  parent[last] = Array.isArray(parent[last]) ? ["/changed"] : `${String(parent[last])} changed`;
  return settings;
}

describe("settings that keep the matches of a fetch", () => {
  it("puts every setting in exactly one group", () => {
    // A new setting fails here. Add it to REPLAN_SETTINGS only if it can never
    // change what is looked up or which match is found; otherwise add it above.
    const all = [...flattenSettings(createDefaultSettings()).keys()].sort();
    expect([...REPLAN_SETTINGS, ...FETCH_SETTINGS].sort()).toEqual(all);
  });

  it.each([...REPLAN_SETTINGS])("keeps them when %s changes", (name) => {
    expect(keepsMatches(createDefaultSettings(), changed(name))).toBe(true);
  });

  it.each(FETCH_SETTINGS)("drops them when %s changes", (name) => {
    expect(keepsMatches(createDefaultSettings(), changed(name))).toBe(false);
  });

  it("drops them for a setting it does not know, and for a mix", () => {
    const before = createDefaultSettings();
    expect(keepsMatches(before, { ...before, brandNew: true } as Settings)).toBe(false);
    expect(keepsMatches({ ...before, brandNew: true } as Settings, before)).toBe(false);
    const mixed = changed("metadata.language");
    mixed.templates.movie = "{title}";
    expect(keepsMatches(before, mixed)).toBe(false);
  });
});
