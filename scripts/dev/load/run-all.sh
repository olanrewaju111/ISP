#!/bin/bash
# Heedfx ISP — run all load & resilience scenarios (L1-L5) end to end.
# Boots the stack if needed (env self-heal included), then runs the scenarios
# in dependency-friendly order: fast concurrency scenarios first, then the two
# paced production-faithful runs (L2 accounting ~3 min, L1 auth storm ~5 min).
set -u
cd /home/z/my-project
ROOT=/home/z/my-project

if ! curl -s -o /dev/null --max-time 3 http://127.0.0.1:3000/api/payments/config; then
  echo "stack down — booting via verify-all.sh (also re-baselines the suites)"
  bash "$ROOT/scripts/dev/verify-all.sh"
fi

echo ""
echo "================ L3 settlement concurrency ================"
bun "$ROOT/scripts/dev/load/l3-payment-concurrency.ts" || true
echo ""
echo "================ L5 notification burst ================"
bun "$ROOT/scripts/dev/load/l5-notification-burst.ts" || true
echo ""
echo "================ L4 FUP sweep at scale ================"
bun "$ROOT/scripts/dev/load/l4-fup-sweep-scale.ts" || true
echo ""
echo "================ L2 accounting ingestion (~3 min) ================"
bun "$ROOT/scripts/dev/load/l2-accounting-load.ts" || true
echo ""
echo "================ L1 auth restart storm (~5 min) ================"
bun "$ROOT/scripts/dev/load/l1-auth-storm.ts" || true
echo ""
echo "ALL LOAD SCENARIOS COMPLETE"
