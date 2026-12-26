// node tree.mjs <root> <files> [flat]   half movies (4 files per folder), half TV (20 per season folder)
import fs from "node:fs"; import path from "node:path";
export function tree(root, n, flat) {
  let made = 0, dirs = 1; fs.mkdirSync(root, { recursive: true });
  const w = (p) => { if (made < n) { fs.writeFileSync(p, ""); made++; } };
  if (flat) { for (let i = 0; made < n; i++) w(path.join(root, `Movie.${i}.2001.1080p.mkv`)); return { files: made, dirs }; }
  for (let i = 0; made < n / 2; i++) { const t = `Movie ${i} (2001)`, d = path.join(root, "Movies", t); fs.mkdirSync(d, { recursive: true }); dirs++;
    for (const e of [".mkv", ".en.srt", ".nfo", "-poster.jpg"]) w(path.join(d, t + e)); }
  for (let i = 0; made < n; i++) { const d = path.join(root, "TV", `Show ${i >> 2}`, `Season 0${i % 4 + 1}`); fs.mkdirSync(d, { recursive: true }); dirs += i % 4 ? 1 : 2;
    for (let e = 1; e <= 10; e++) { const b = `Show ${i >> 2} - S0${i % 4 + 1}E${String(e).padStart(2, "0")}`; w(path.join(d, b + ".mkv")); w(path.join(d, b + ".en.srt")); } }
  return { files: made, dirs };
}
if (import.meta.main ?? process.argv[1].endsWith("tree.mjs")) console.log(JSON.stringify(tree(process.argv[2], +process.argv[3], process.argv[4] === "flat")));
