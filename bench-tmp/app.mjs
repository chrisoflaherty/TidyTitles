// node bench-tmp/app.mjs <out-e2e dir> <watch folder>    the real app (e2e build: fake providers), default watch timings
import { _electron } from "playwright-core"; import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module";
const [, , outDir, folder, N] = process.argv; const cfg = fs.mkdtempSync("/tmp/appcfg-"); const r1 = (x) => Math.round(x * 10) / 10;
fs.writeFileSync(cfg + "/config.toml", `[api]\ntmdb_api_key = "x"\ntvdb_api_key = "x"\n[watch]\nenabled = true\nfolders = [${JSON.stringify(folder)}]\nrecursive = true\nmode = "review"\nsettle_seconds = 2\n`);
const t0 = performance.now(); const app = await _electron.launch({ executablePath: createRequire(import.meta.url)("electron"), args: ["--no-sandbox", path.resolve(outDir, "main/index.js")], cwd: "apps/desktop", env: { ...process.env, TIDYTITLES_E2E: "1", TIDYTITLES_CONFIG_DIR: cfg } });
try { const page = await app.firstWindow({ timeout: 120000 }); await page.waitForSelector(".app:not(.app-loading)", { timeout: 120000 }); const ready = performance.now() - t0;
  // the first 15 s of the open window: the longest wait for an answer from the main process
  const first = r1(await page.evaluate(async (ms) => { let worst = 0; const t = performance.now(); while (performance.now() - t < ms) { const s = performance.now(); await window.tidytitles.getWatchState(); worst = Math.max(worst, performance.now() - s); await new Promise((q) => setTimeout(q, 10)); } return worst; }, N ? 15000 : 1500));
  const main = () => app.evaluate(() => { const h = globalThis.__h; const v = h ? h.max / 1e6 : 0; h?.reset(); if (!h) { globalThis.__h = process.getBuiltinModule("node:perf_hooks").monitorEventLoopDelay({ resolution: 1 }); globalThis.__h.enable(); } return v; });
  await main(); const blocks = [], pings = [], resumes = [];
  for (let i = 0; i < +(N ?? 4); i++) { await page.evaluate(() => window.tidytitles.setWatchPaused(true)); await page.waitForTimeout(400); await main();
    const p = await page.evaluate(async () => { let done = false, worst = 0; const t = performance.now(); const r = window.tidytitles.setWatchPaused(false).then(() => { done = true; return performance.now() - t; }); while (!done || performance.now() - t < 1000) { const s = performance.now(); await window.tidytitles.getWatchState(); worst = Math.max(worst, performance.now() - s); await new Promise((q) => setTimeout(q, 10)); } return [worst, await r]; });
    pings.push(r1(p[0])); resumes.push(r1(p[1])); blocks.push(r1(await main())); }
  const f = path.join(folder, "Inception.2010.720p.mkv"); const s = performance.now(); fs.writeFileSync(f, "x"); await page.getByTestId("file-row").filter({ hasText: "Inception.2010" }).waitFor({ timeout: 60000 }); const row = performance.now() - s; fs.rmSync(f);
  console.log(JSON.stringify({ app: path.basename(outDir), folder: path.basename(folder), windowReadyMs: r1(ready), slowestAnswerAfterOpenMs: first, resume: { mainBlockMs: blocks, slowestAnswerToWindowMs: pings, totalMs: resumes }, newFileInListMs: r1(row) }));
} finally { await app.close(); fs.rmSync(cfg, { recursive: true, force: true }); }
