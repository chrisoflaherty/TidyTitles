# The real app under xvfb: watch folder on SMB with a 2 ms round trip, then on the local disk.
. bench-tmp/smb.sh; for n in 200 1000 5000; do node bench-tmp/tree.mjs /tmp/t$n $n >/dev/null; done
for r in 1 2 3; do for n in 5000 1000; do for i in main fix; do
 [ $n = 5000 ] && [ $r -gt 3 ] && continue
 echo "APP smb-$n $(timeout 150 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /mnt/smb/t$n 1)"; [ $n = 1000 ] && echo "APP local-$n $(timeout 100 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /tmp/t$n 1)"; done; done; done
