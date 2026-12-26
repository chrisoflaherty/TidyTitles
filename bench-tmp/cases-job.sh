E="$PWD/node_modules/electron/dist/electron"; D=packages/core/dist
for i in main fix; do for c in movedIn renamed recreated openWhileRemoved replacedByLink rootReplaced unreadable pausedInScan remounted cycles; do
 (echo "CASE node $(timeout 200 node --expose-gc bench-tmp/cases.mjs $D/$i.js $c 2>&1 | tail -1 | cut -c1-300) $i $c") &
 (echo "CASE el $(timeout 200 env ELECTRON_RUN_AS_NODE=1 "$E" --expose-gc bench-tmp/cases.mjs $D/$i.js $c 2>&1 | tail -1 | cut -c1-300) $i $c") & done; wait; done
