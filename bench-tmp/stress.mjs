// node stress.mjs <core.js> <seconds> <seed>   random real changes; timed rescans are OFF, so a file is found only if a watch reported it
import fs from "node:fs"; import path from "node:path"; const [, , coreFile, SECS, SEED] = process.argv; const core = await import(path.resolve(coreFile));
let seed = +SEED; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 9) % n; }; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fs.mkdtempSync("/tmp/stress-"); const P = fs.promises; const dirs = [root]; const born = new Map(), seen = new Map(); let k = 0;
for (let i = 0; i < 300; i++) { const d = path.join(dirs[rnd(dirs.length)], "d" + k++); fs.mkdirSync(d); dirs.push(d); }
const w = new core.FolderWatcher({ folders: [root], recursive: true, extensions: core.MEDIA_EXTENSIONS, settleMs: 1e9, rescanMs: 1e9, pollingRescanMs: 1e9, onReady() {}, onEvent(e) { if (e.type === "arriving" && !seen.has(e.path)) seen.set(e.path, performance.now()); } });
await w.start(); const end = Date.now() + SECS * 1000; const n = { file: 0, nest: 0, move: 0, recreate: 0, swap: 0 };
const add = async (d) => { const p = path.join(d, `f${k++}.mkv`); await P.writeFile(p, "x"); born.set(p, performance.now()); };
const prune = (d) => { for (let i = dirs.length - 1; i >= 0; i--) if (dirs[i] === d || dirs[i].startsWith(d + "/")) dirs.splice(i, 1); for (const p of born.keys()) if (p.startsWith(d + "/")) born.delete(p); };
while (Date.now() < end) { const d = dirs[rnd(dirs.length)]; const op = rnd(10);
  if (op < 4) { n.file++; await add(d); }
  else if (op < 6) { n.nest++; const a = path.join(d, "n" + k++), b = path.join(a, "m" + k++); await P.mkdir(b, { recursive: true }); dirs.push(a, b); await add(b); await add(a); }
  else if (d !== root) { if (op < 8) { n.move++; const t = path.join(root, "mv" + k++); const files = [...born.keys()].filter((p) => p.startsWith(d + "/")); const subs = dirs.filter((x) => x === d || x.startsWith(d + "/")); await P.rename(d, t); const now = performance.now(); prune(d); for (const f of files) born.set(t + f.slice(d.length), now); for (const s of subs) dirs.push(t + s.slice(d.length)); await add(t); }
    else if (op === 8) { n.recreate++; prune(d); await P.rm(d, { recursive: true }); await P.mkdir(d); dirs.push(d); if (rnd(2)) await sleep(rnd(900)); await add(d); }
    else { n.swap++; const t = d + "-old" + k++; prune(d); await P.rename(d, t); await P.mkdir(d); dirs.push(d); await sleep(rnd(700)); await add(d); } }
  await sleep(rnd(8) ? rnd(40) : rnd(1200)); }
await sleep(3000); const lat = [], missed = []; for (const [p, t] of born) { if (!fs.existsSync(p)) continue; const s = seen.get(p); if (s === undefined) missed.push(p.slice(root.length)); else lat.push(s - t); } lat.sort((a, b) => a - b);
w.stop(); console.log(JSON.stringify({ stress: path.basename(coreFile), node: process.versions.node, ops: n, files: lat.length + missed.length, missed: missed.length, medianMs: Math.round(lat[lat.length >> 1]), slowestMs: Math.round(lat.at(-1)) })); fs.rmSync(root, { recursive: true }); process.exit(0);
