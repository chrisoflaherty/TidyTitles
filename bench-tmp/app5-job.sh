. bench-tmp/smb.sh
for r in 1 2 3; do for i in main fix; do echo "APP smb-5000 $(timeout 150 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /mnt/smb/t5000 1)"; done; done
for n in 200 1000 5000; do node bench-tmp/tree.mjs /tmp/t$n $n > /dev/null; done
for r in 1 2 3 4 5; do for i in main fix; do for n in 200 1000; do echo "APP smb-$n $(timeout 150 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /mnt/smb/t$n 1)"; done; echo "APP local-5000 $(timeout 150 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /tmp/t5000 1)"; done; done
