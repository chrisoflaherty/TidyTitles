// node watch.mjs <core.js> <start|writer|limit> <dir> [seconds]    prints one JSON line. Real FolderWatcher, default timings.
import fs from "node:fs"; import path from "node:path"; import { syncBuiltinESMExports } from "node:module"; import { monitorEventLoopDelay } from "node:perf_hooks"; import { spawn } from "node:child_process";
const [, , coreFile, scenario, dir, secs] = process.argv;
let depth = 0; const W = { calls: 0, ms: 0, longest: 0, threw: {} };
const real = fs.watch;
fs.watch = function (...a) { W.calls++; const t = performance.now(); depth++; try { return real.apply(this, a); } catch (e) { if (depth === 1) W.threw[e.code] = (W.threw[e.code] ?? 0) + 1; throw e; } finally { depth--; if (!depth) { const d = performance.now() - t; W.ms += d; W.longest = Math.max(W.longest, d); } } };
const S = { calls: 0 }; for (const n of ["readdirSync", "statSync", "lstatSync"]) { const f = fs[n]; fs[n] = function (...a) { S.calls++; return f.apply(this, a); }; }
syncBuiltinESMExports();
const core = await import(path.resolve(coreFile));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inotify = () => { let n = 0; for (const f of fs.readdirSync("/proc/self/fdinfo")) { try { n += fs.readFileSync("/proc/self/fdinfo/" + f, "utf8").split("inotify wd").length - 1; } catch {} } return n; };
const mb = () => { global.gc?.(); return Math.round(process.memoryUsage().rss / 1e5) / 10; };
const r1 = (x) => Math.round(x * 10) / 10;
const h = monitorEventLoopDelay({ resolution: 1 }); h.enable();
async function phase(fn, tail = 0) { h.reset(); const w0 = { ...W }, s0 = S.calls, c = process.cpuUsage(), t = performance.now(); const v = await fn(); const ms = performance.now() - t; if (tail) await sleep(tail); await sleep(5); const u = process.cpuUsage(c); return { ms: r1(ms), block: r1(h.max / 1e6), cpu: r1((u.user + u.system) / 1000), syncCalls: S.calls - s0, watchCalls: W.calls - w0.calls, v }; }
const waiters = new Map(); const events = {};
const w = new core.FolderWatcher({ folders: [dir], recursive: true, extensions: core.MEDIA_EXTENSIONS, settleMs: 10_000,
  onReady() {}, onEvent(e) { events[e.type] = (events[e.type] ?? 0) + 1; if (e.type === "arriving") { waiters.get(e.path)?.(performance.now()); waiters.delete(e.path); } } });
const arrives = (p) => new Promise((r) => waiters.set(p, r));
const out = { core: path.basename(coreFile), node: process.versions.node, scenario }; const rss0 = mb();
if (scenario === "start") {
  const s = await phase(() => w.start(), 200); out.start = s; out.fsWatchLongest = r1(W.longest); out.inotify = inotify(); out.rssMB = r1(mb() - rss0); out.polling = events.polling ?? 0;
  const deep = fs.existsSync(path.join(dir, "Movies")) ? path.join(dir, "Movies") : dir;
  const one = []; let block = 0, cpu = 0, sync = 0;
  for (let i = 0; i < 4; i++) { const d = path.join(deep, `New ${i} (2020)`), p = path.join(d, "new.mkv"); const g = arrives(p); const t = performance.now();
    const q = await phase(async () => { await fs.promises.mkdir(d); await fs.promises.writeFile(p, "x"); return Promise.race([g, sleep(35_000).then(() => NaN)]); }, 150); one.push(r1(q.v - t)); block = Math.max(block, q.block); cpu += q.cpu; sync += q.syncCalls; await sleep(700); }
  out.oneNew = { noticedMs: one, block, cpuEach: r1(cpu / 4), syncEach: sync / 4 };
  // 500 files in 125 new folders at once
  const many = Array.from({ length: 500 }, (_, i) => path.join(deep, `Bulk ${i >> 2} (2020)`, `b${i}.mkv`)); const t0 = performance.now();
  const g = Promise.all(many.map(arrives));
  const b = await phase(async () => { for (const p of many) { await fs.promises.mkdir(path.dirname(p), { recursive: true }); await fs.promises.writeFile(p, "x"); } return Promise.race([g.then((a) => Math.max(...a)), sleep(35_000).then(() => NaN)]); }, 900); out.bulk500 = { lastNoticedMs: r1(b.v - t0), block: b.block, cpu: b.cpu, sync: b.syncCalls };
  // rename those 500 in place, as an automatic batch does
  const rn = await phase(async () => { for (const p of many) await fs.promises.rename(p, p.replace(/b(\d+)\.mkv$/, "Named $1.mkv")); }, 1500); out.rename500 = { block: rn.block, cpu: rn.cpu, sync: rn.syncCalls };
  const del = await phase(async () => { for (const d of new Set(many.map((p) => path.dirname(p)))) await fs.promises.rm(d, { recursive: true }); for (let i = 0; i < 4; i++) await fs.promises.rm(path.join(deep, `New ${i} (2020)`), { recursive: true }); }, 1500); out.delete = { block: del.block, cpu: del.cpu, sync: del.syncCalls }; out.inotifyAfter = inotify();
  out.stop = await phase(async () => w.stop()); delete out.stop.v; delete out.start.v;
} else if (scenario === "netstart") {
  const s = await phase(() => w.start(), 300); delete s.v; out.start = s; out.fsWatchLongest = r1(W.longest); out.fsWatchTotal = r1(W.ms); out.inotify = inotify(); w.stop();
} else if (scenario === "arrivals") {
  await w.start(); const t = [], n = +secs; for (let i = 0; i < n; i++) { await sleep(1500 + (i * 3700) % 9000); const p = path.join(dir, `arr${process.pid}-${i}.mkv`); const g = arrives(p); const s = performance.now(); fs.writeFileSync(p, "x"); t.push(Math.round(await g - s)); fs.rmSync(p); } out.noticedMs = t; out.polling = events.polling ?? 0; w.stop();
} else if (scenario === "writer") {
  await w.start(); await sleep(1200);
  const target = fs.existsSync(path.join(dir, "Movies")) ? path.join(dir, "Movies", "Movie 1 (2001)", "download.bin") : path.join(dir, "download.bin");
  // 64 KB writes at 40 MB/s (640 a second), as a download client does, in another process
  const child = spawn("node", ["-e", `const fs=require("fs");const f=fs.openSync(${JSON.stringify(target)},"w");const b=Buffer.alloc(65536);let n=0;const t=Date.now();const i=setInterval(()=>{const due=(Date.now()-t)*0.64;while(n<due){fs.writeSync(f,b,0,65536,(n%800)*65536);n++}if(Date.now()-t>6000){clearInterval(i);console.log(n)}},5)`], { stdio: ["ignore", "pipe", "ignore"] });
  let wrote = ""; child.stdout.on("data", (d) => (wrote += d));
  const q = await phase(() => new Promise((r) => child.on("exit", r))); out.writes = +wrote; out.cpuPercent = r1(q.cpu / q.ms * 100); out.block = q.block; out.syncCalls = q.syncCalls; out.inotify = inotify();
  fs.rmSync(target); w.stop();
} else if (scenario === "limit") {
  const n = +secs || 45; const series = []; const s = await phase(() => w.start(), 100); series.push({ t: 0, block: s.block, inotify: inotify(), rss: mb() });
  const other = () => new Promise((r) => { const c = spawn("node", ["-e", `try{require("fs").mkdirSync("/tmp/other-w",{recursive:true});require("fs").watch("/tmp/other-w").close();console.log("ok")}catch(e){console.log(e.code)}`]); let o = ""; c.stdout.on("data", (d) => (o += d)); c.on("exit", () => r(o.trim())); });
  out.otherProgram = await other();
  for (let t = 11; t <= n; t += 11) { const p = await phase(() => sleep(11_000)); series.push({ t, block: p.block, cpu: p.cpu, inotify: inotify(), rss: mb(), sync: p.syncCalls }); }
  out.series = series; out.threw = W.threw; out.events = events; const p = path.join(dir, "zz.mkv"); const g = arrives(p); const t = performance.now(); fs.writeFileSync(p, "x"); out.noticedMs = r1((await Promise.race([g, sleep(35_000).then(() => NaN)])) - t); fs.rmSync(p); w.stop(); out.inotifyAfterStop = inotify();
}
console.log(JSON.stringify(out)); process.exit(0);
