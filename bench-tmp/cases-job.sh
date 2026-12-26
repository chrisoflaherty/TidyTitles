E="$PWD/node_modules/electron/dist/electron"; D=packages/core/dist
for i in main fix; do for c in movedIn renamed recreated openWhileRemoved replacedByLink rootReplaced unreadable pausedInScan remounted cycles; do
 (echo "CASE node $(timeout 200 node --expose-gc bench-tmp/cases.mjs $D/$i.js $c 2>&1 | grep -v '^ *at ' | tr '\n' ' ' | cut -c1-500) $i $c") &
 (echo "CASE el $(timeout 200 env ELECTRON_RUN_AS_NODE=1 "$E" --expose-gc bench-tmp/cases.mjs $D/$i.js $c 2>&1 | grep -v '^ *at ' | tr '\n' ' ' | cut -c1-500) $i $c") & done; wait; done
for i in main fix; do for s in 11 12; do (echo "OFF $(node bench-tmp/stress.mjs $D/$i.js 40 $s)") & (echo "OFF $(ELECTRON_RUN_AS_NODE=1 "$E" bench-tmp/stress.mjs $D/$i.js 40 $s)") & done; wait; done
