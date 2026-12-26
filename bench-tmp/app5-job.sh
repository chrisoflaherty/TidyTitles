. bench-tmp/smb.sh
for r in 1 2 3 4 5; do for i in main fix; do echo "APP smb-5000 $(timeout 150 xvfb-run -a node bench-tmp/app.mjs apps/desktop/out-$i /mnt/smb/t5000 1)"; done; done
