# Random real changes with timed rescans off and on, limits, cases, memory over many cycles, then the repository's suites.
E="$PWD/node_modules/electron/dist/electron"; D=packages/core/dist
sed 's/rescanMs: 1e9, pollingRescanMs: 1e9/rescanMs: 30000, pollingRescanMs: 10000/' bench-tmp/stress.mjs > bench-tmp/stress-on.mjs
for s in 1 2 3; do for i in main fix; do (echo "OFF $(node bench-tmp/stress.mjs $D/$i.js 45 $s)") & (echo "OFF $(ELECTRON_RUN_AS_NODE=1 "$E" bench-tmp/stress.mjs $D/$i.js 45 $s)") & done; wait; done
for i in main fix; do (echo "ON $(node bench-tmp/stress-on.mjs $D/$i.js 45 7)") & (echo "ON $(ELECTRON_RUN_AS_NODE=1 "$E" bench-tmp/stress-on.mjs $D/$i.js 45 7)") & done; wait
sudo -n true; for i in main fix; do for rt in node el; do [ $rt = el ] && X="env ELECTRON_RUN_AS_NODE=1 $E" || X=node; echo "CASES $rt $(timeout 170 $X --expose-gc bench-tmp/cases.mjs $D/$i.js)"; done; done
node bench-tmp/tree.mjs /tmp/t50000 50000 >/dev/null
sudo sysctl -q fs.inotify.max_user_watches=5000; for i in main fix; do (echo "LIMIT5000 el $(ELECTRON_RUN_AS_NODE=1 "$E" --expose-gc bench-tmp/watch.mjs $D/$i.js limit /tmp/t50000 22)"); echo "LIMIT5000 node $(node --expose-gc bench-tmp/watch.mjs $D/$i.js limit /tmp/t50000 22)"; done
sudo sysctl -q fs.inotify.max_user_watches=655360
