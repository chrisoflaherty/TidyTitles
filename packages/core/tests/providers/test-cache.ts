import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { APICache } from "../../src/providers/cache";

export function testCache(): APICache {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "tidytitles-provider-"));
  onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
  return new APICache({ cacheDir });
}
