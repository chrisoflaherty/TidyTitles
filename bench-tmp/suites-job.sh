# The desktop suites on Linux: with the new watcher, then with the old one.
sudo sysctl -q kernel.apparmor_restrict_unprivileged_userns=0
git checkout -q apps/desktop/src/e2e/main.ts
for i in fix main; do
  [ $i = main ] && cp bench-tmp/before.ts.txt packages/core/src/watcher.ts || cp /tmp/after.ts packages/core/src/watcher.ts
  npm run build > /tmp/b.txt 2>&1 || tail -5 /tmp/b.txt
  echo "== $i"; [ $i = fix ] && (cd packages/core && npx vitest run 2>&1 | grep -E "×|FAIL|Tests |Files "; cd ../cli && npx vitest run 2>&1 | grep -E "×|FAIL|Tests |Files ")
  (cd apps/desktop && npx vitest run 2>&1 | grep -E "×|FAIL|Tests |Files ")
  (cd apps/desktop && timeout 400 xvfb-run -a npm run test:e2e > /tmp/e2e-$i.txt 2>&1; echo "e2e exit $?"; grep -E "×|FAIL|Tests |Files |Error:" /tmp/e2e-$i.txt | head -40)
done
