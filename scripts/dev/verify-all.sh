#!/bin/bash
# Heedfx ISP — boot the dev stack (Next.js + FreeRADIUS lab) and run the FULL
# current-lifecycle regression rail in one shot. Canonical post-refactor gate:
# every suite recorded in the Runbook (§21/§23/§25/§26/§27/§28 + §27 monthly
# follow-up) plus the unit suite and a type check. Used after sandbox VM
# recycling where processes die between tool calls but files persist.
#
# Note: the old Phase-2/3 rails (verify-payments.sh, verify-mobile-journey*.sh,
# verify-flw-live-path.ts) are superseded by the per-feature suites below and
# remain runnable standalone — they are not part of the canonical rail.
set -u
if [[ "${NODE_ENV:-}" == "production" ]]; then
  echo "ERROR: refusing to run destructive developer verification in NODE_ENV=production." >&2
  exit 2
fi
if [[ "${HFX_ALLOW_DESTRUCTIVE_DEV_SWEEP:-0}" != "1" ]]; then
  echo "ERROR: this sweep starts a lab RADIUS stack and mutates test records. Re-run only after verifying the target DB is a disposable dev/staging database with HFX_ALLOW_DESTRUCTIVE_DEV_SWEEP=1." >&2
  exit 2
fi
cd /home/z/my-project
ROOT=/home/z/my-project

echo "=== [0] validate operator-provided lab secrets ==="
if [ ! -f .env ]; then
  echo "ERROR: .env is missing. Copy .env.example and generate RADIUS_REST_SECRET (48 hex) and NAS_RADIUS_SECRET (64 hex)." >&2
  exit 1
fi
REST_SECRET=$(sed -n 's/^RADIUS_REST_SECRET=//p' .env | tail -n 1 | tr -d "\"'[:space:]")
NAS_SECRET=$(sed -n 's/^NAS_RADIUS_SECRET=//p' .env | tail -n 1 | tr -d "\"'[:space:]")
if [[ ! "$REST_SECRET" =~ ^[0-9a-fA-F]{48}$ || ! "$NAS_SECRET" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "ERROR: .env must contain RADIUS_REST_SECRET (48 hex) and NAS_RADIUS_SECRET (64 hex). No known defaults are installed." >&2
  exit 1
fi
echo ".env secret shape checks passed; values were not printed."

echo ""
echo "=== [1] Next.js dev server ==="
if ! curl -s -o /dev/null --max-time 3 http://127.0.0.1:3000/api/payments/config; then
  setsid bash -c 'exec bun run dev > dev.log 2>&1 < /dev/null' & disown
  for i in $(seq 1 40); do
    sleep 1
    CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3000/api/payments/config 2>/dev/null)
    [ "$CODE" != "000" ] && { echo "up after ${i}s (HTTP $CODE)"; break; }
  done
fi
curl -s -o /dev/null -w "probe: HTTP %{http_code}\n" --max-time 5 http://127.0.0.1:3000/api/payments/config

echo ""
echo "=== [2] FreeRADIUS (rlm_rest -> platform) ==="
bash $ROOT/scripts/dev/start-freeradius-lab.sh
grep -c "Ready to process requests" /tmp/freeradius.log 2>/dev/null || { echo "FREERADIUS NOT READY:"; tail -5 /tmp/freeradius.log; }

FAILURES=0
run_suite() {
  local label="$1"; shift
  echo ""
  echo "=== $label ==="
  local out
  if out=$("$@" 2>&1); then
    echo "$out" | tail -3
    echo "--> PASS: $label"
  else
    echo "$out" | tail -20
    echo "--> FAIL: $label"
    FAILURES=$((FAILURES + 1))
  fi
}

echo ""
echo "=== [3] RADIUS wire tests (lab NAS path) ==="
echo "--- 3a auth OK ---"
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 labpass123
echo "--- 3b auth wrong password (expect REJECT) ---"
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 wrongpass
echo "--- 3c voucher auth ---"
python3 scripts/dev/radius_lab_client.py auth HFXV-55A8-C3AF-B90F HFXV-55A8-C3AF-B90F
echo "--- 3d accounting start/interim/dup/stop ---"
export RADIUS_LAB_SESSION=hfx-reverify-$(date +%s)
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 start
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 interim
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 interim-dup
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 stop

run_suite "[4] type check (tsc --noEmit)"            npx tsc --noEmit
run_suite "[5] unit suite (bun test scripts/dev/unit/)" bun test scripts/dev/unit/
run_suite "[6] adversarial suite (62 checks)"        bun scripts/dev/verify-adversarial.ts
run_suite "[7] §23 NAS wiring bench (NAS-BENCH-01)"  bun scripts/dev/verify-nas-wiring.ts NAS-BENCH-01
run_suite "[8] §25 portal register (run 1)"          bun scripts/dev/verify-portal-register.ts
run_suite "[9] §25 portal register (run 2, idempotent)" bun scripts/dev/verify-portal-register.ts
run_suite "[10] §25 register→portal journey"         bun scripts/dev/verify-register-to-portal.ts
run_suite "[11] §26 PPPoE one-device rule (BR-043)"  bun scripts/dev/verify-pppoe-one-device.ts
run_suite "[12] §27 PPPoE connection + usage history" bun scripts/dev/verify-pppoe-connection.ts
run_suite "[13] §28 BR-044 OTP delivery"             bun scripts/dev/verify-otp-delivery.ts
run_suite "[14] §27 follow-up ?months param probe"   bun scripts/dev/verify-monthly-param.ts

echo ""
if [ "$FAILURES" -eq 0 ]; then
  echo "=== SWEEP COMPLETE: ALL SUITES PASS ==="
else
  echo "=== SWEEP COMPLETE: $FAILURES SUITE(S) FAILED ==="
fi
exit "$FAILURES"
