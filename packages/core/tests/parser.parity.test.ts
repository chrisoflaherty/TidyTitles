import { afterEach, expect, it, vi } from "vitest";

// One disagreement outside the selected fields, without requiring Python in CI.
vi.mock("node:fs", () => ({ readFileSync: () => "Show.S01E01.mkv\n" }));
vi.mock("node:child_process", () => ({
  execFileSync: () => JSON.stringify({ title: "Show", mediaType: "tv_episode", season: 1, episode: 2 }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

async function report(fields: string): Promise<string> {
  vi.spyOn(process, "argv", "get").mockReturnValue(["tsx", "parser-parity.ts", "--fields", fields]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await import("../scripts/parser-parity");
  return log.mock.calls.flat().join("\n");
}

it("rejects unknown parity fields", async () => {
  await expect(report("bogus")).rejects.toThrow("Unknown field: bogus");
});

it("counts requested fields once and checks all key fields independently", async () => {
  const output = await report("title,title,year");
  expect(output.match(/title\s+1\/1/g)).toHaveLength(1);
  expect(output).toMatch(/year\s+1\/1/);
  expect(output).toMatch(/key fields\s+0\/1/);
});
