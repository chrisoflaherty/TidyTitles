// node cli-watch.mjs <cli.mjs> <files already in the folder> <seconds of download> [runtime]
// The real `tidytitles watch --auto` on a flat downloads folder while another file is being downloaded into it at 40 MB/s (64 KB writes).
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process"; import { tree } from "./tree.mjs";
const [, , cli, N, SECS, rt] = process.argv; const base = fs.mkdtempSync("/tmp/cliw-"), dir = base + "/Downloads"; const secs = +SECS; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
tree(dir, +N, true); fs.mkdirSync(base + "/c"); fs.writeFileSync(base + "/c/config.toml", '[api]\ntmdb_api_key = "x"\n');
const p = spawn(rt || "node", ["--import", path.resolve("bench-tmp/fakefetch.mjs"), cli, "watch", dir, "-r", "--auto", "--settle", "2", "--json"], { env: { ...process.env, TIDYTITLES_CONFIG_DIR: base + "/c", XDG_CACHE_HOME: base + "/k", ...(rt ? { ELECTRON_RUN_AS_NODE: "1" } : {}) }, stdio: ["ignore", "pipe", "inherit"] });
const ev = []; let buf = ""; p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { try { ev.push([performance.now(), JSON.parse(buf.slice(0, i))]); } catch {} buf = buf.slice(i + 1); } });
const cpu = () => { const f = fs.readFileSync(`/proc/${p.pid}/stat`, "utf8").split(") ")[1].split(" "); return (+f[11] + +f[12]) * 10; };
while (!ev.some((e) => e[1].event === "started")) await sleep(20); await sleep(1000);
const c0 = cpu(), t0 = performance.now(); const part = path.join(dir, "Big.2020.mkv.part");
const dl = spawn("node", ["-e", `const fs=require("fs");const f=fs.openSync(${JSON.stringify(part)},"w");const b=Buffer.alloc(65536);let n=0;const t=Date.now();const i=setInterval(()=>{const due=(Date.now()-t)*0.64;while(n<due){fs.writeSync(f,b,0,65536,(n%800)*65536);n++}if(Date.now()-t>${secs * 1000})process.exit()},5)`]); const dlDone = new Promise((r) => dl.on("exit", r));
await sleep(1500); const name = path.join(dir, "Arrival.77.2001.mkv"); const born = performance.now(); fs.writeFileSync(name, "x");
await dlDone; const c1 = cpu(), t1 = performance.now(); fs.rmSync(part);
const at = (k) => { const e = ev.find((e) => e[1].event === k && e[1].path === name); return e && Math.round(e[0] - born); }; const limit = performance.now() + 90_000; while (at("renamed") === undefined && performance.now() < limit) await sleep(50);
const s = performance.now(); p.kill("SIGINT"); await new Promise((r) => p.on("exit", r));
console.log(JSON.stringify({ cli: path.basename(cli), rt: rt ? "electron" : process.versions.node, already: +N, downloadSeconds: secs, cpuPercent: Math.round((c1 - c0) / (t1 - t0) * 1000) / 10, noticedMs: at("arriving"), renamedMs: at("renamed"), stopMs: Math.round(performance.now() - s) })); fs.rmSync(base, { recursive: true }); process.exit(0);
