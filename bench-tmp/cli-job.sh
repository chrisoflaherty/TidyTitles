# The real CLI on Node 22, flat folder, another file being downloaded into it; then watch counts, memory, new-file times.
node -v
for r in 1 2 3 4 5; do for n in 20 200 1000 5000; do for i in main fix; do [ $n = 5000 ] && [ $r -gt 3 ] && continue; echo "CLI $n $(node bench-tmp/cli-watch.mjs /tmp/cli-$i.mjs $n 6)"; done; done; done
D=packages/core/dist; E="$PWD/node_modules/electron/dist/electron"; for n in 200 1000 5000 50000; do node bench-tmp/tree.mjs /tmp/t$n $n >/dev/null; done
for r in 1 2 3 4 5; do for n in 200 1000 5000 50000; do for i in main fix; do [ $n = 50000 ] && [ $r -gt 3 ] && continue; echo "S node22-$n $(node --expose-gc bench-tmp/watch.mjs $D/$i.js start /tmp/t$n)"; echo "S electron-$n $(ELECTRON_RUN_AS_NODE=1 $E --expose-gc bench-tmp/watch.mjs $D/$i.js start /tmp/t$n)"; done; done; done
