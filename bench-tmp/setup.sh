# Builds core, the CLI and the e2e app from this branch ("fix") and with the old watcher.ts ("main").
set -e
sed -i '/watchTimings:/d;/one-second rescans/d' apps/desktop/src/e2e/main.ts
cp packages/core/src/watcher.ts /tmp/after.ts
for i in main fix; do
  if [ $i = main ]; then cp bench-tmp/before.ts.txt packages/core/src/watcher.ts; else cp /tmp/after.ts packages/core/src/watcher.ts; fi
  (cd packages/core && npx tsup > /dev/null); (cd packages/cli && npx tsup > /dev/null && cp dist/tidytitles.mjs /tmp/cli-$i.mjs)
  (cd apps/desktop && npx electron-vite build --mode e2e > /dev/null 2>&1 && rm -rf out-$i && mv out-e2e out-$i)
  cp packages/core/dist/index.js /tmp/$i.js
done
cp /tmp/main.js /tmp/fix.js packages/core/dist/
echo "perFolder in: main $(grep -c watchPerFolder /tmp/cli-main.mjs apps/desktop/out-main/main/index.js | tr '\n' ' ') fix $(grep -c watchPerFolder /tmp/cli-fix.mjs apps/desktop/out-fix/main/index.js | tr '\n' ' ')"
