#!/bin/bash
# Rotate the RADIUS REST shared secret on BOTH sides in one change window
# (Runbook §7/§14 deployment gate): the platform `.env` copy and the
# FreeRADIUS REST module header (`infra/freeradius/etc/sites-enabled/heedfx`,
# the source of truth the lab deployer syncs into .freeradius-lab/raddb).
#
# Why a script: both processes read the secret at process start, so a
# one-sided edit produces the documented §7 signature (every authorize call
# answers 401 BAD_SHARED_SECRET / NO REPLY) until the second side is updated
# AND both processes restart. This script does the whole window:
#   1. generate a fresh 48-hex secret (openssl rand -hex 24, per compose hint)
#   2. upsert it into .env (a recycled VM regenerates .env from a template
#      and loses the line entirely — the upsert handles that shape)
#   3. rewrite both X-RADIUS-SECRET header lines in the FreeRADIUS config
#   4. restart FreeRADIUS (redeploying the runtime raddb) and the dev server
#   5. prove the pair over the wire: Access-Accept for valid credentials,
#      Access-Reject for wrong ones, accounting round-trip, DB-side state
#
# Masked output only — the secret value is never printed.
set -euo pipefail
cd /home/z/my-project
ROOT=/home/z/my-project
SITES=$ROOT/infra/freeradius/etc/sites-enabled/heedfx
ENVF=$ROOT/.env
STAMP=$(date -u +%Y-%m-%dT%H:%MZ)

NEW_SECRET=$(openssl rand -hex 24)
echo "[1/5] generated fresh secret: ${NEW_SECRET:0:4}…<masked ${#NEW_SECRET} hex>"

if grep -q "^RADIUS_REST_SECRET=" "$ENVF" 2>/dev/null; then
  sed -i "s/^RADIUS_REST_SECRET=.*/RADIUS_REST_SECRET=$NEW_SECRET/" "$ENVF"
  echo "[2/5] .env: existing RADIUS_REST_SECRET line rotated"
else
  printf '\n# FreeRADIUS <-> platform REST shared secret (rotated %s; lab value — production must rotate again in its own change window, Runbook §14)\nRADIUS_REST_SECRET=%s\n' "$STAMP" "$NEW_SECRET" >> "$ENVF"
  echo "[2/5] .env: line was MISSING (recycled env) — appended fresh"
fi

OLD_COUNT=$(grep -c "X-RADIUS-SECRET: " "$SITES")
# Secret swap matches THROUGH the closing quote and restores exactly one:
#   sed 1: `[^"]*"`  — value + closing quote, rewritten in place (the normal
#          canonical shape). Adding a quote after a quote-PRESERVING match
#          would double it (`value""`) and a real radiusd refuses to boot on
#          the stray token — the mirror image of the original
#          Unterminated-string bug (which an unanchored `.*` caused).
#   sed 2: `[^"]*$`  — repairs lines already corrupted to quote-less shape;
#          cannot touch healthy lines (their `"` blocks the EOL match).
sed -i -e "s/X-RADIUS-SECRET: [^\"]*\"/X-RADIUS-SECRET: $NEW_SECRET\"/" -e "s/X-RADIUS-SECRET: [^\"]*$/X-RADIUS-SECRET: $NEW_SECRET\"/" "$SITES"
echo "[3/5] FreeRADIUS config: $OLD_COUNT header line(s) rotated in $SITES"
# Boot-safety gate: exactly one closing quote per header line (a doubled
# quote `""` would be caught here instead of by a dead radiusd on a host).
if grep -q 'X-RADIUS-SECRET: [^"]*""' "$SITES"; then
  echo "ABORT: doubled closing quote produced — refusing to deploy a config radiusd cannot parse" >&2
  exit 1
fi

if ! diff -q "$SITES" "$ROOT/.freeradius-lab/raddb/sites-enabled/heedfx" >/dev/null 2>&1; then
  cp "$SITES" "$ROOT/.freeradius-lab/raddb/sites-enabled/heedfx"
  echo "      runtime raddb synced from infra"
fi
pkill -x freeradius 2>/dev/null || true; sleep 1
bash "$ROOT/scripts/dev/start-freeradius-lab.sh"

echo "[4/5] restarting dev server (env is read at process start)"
pkill -f "next dev -p 3000" 2>/dev/null || true; pkill -f "bun run dev" 2>/dev/null || true; sleep 2
setsid bash -c 'exec bun run dev > dev.log 2>&1 < /dev/null' & disown
for i in $(seq 1 45); do
  sleep 1
  CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 2 http://127.0.0.1:3000/api/payments/config 2>/dev/null || true)
  [ "$CODE" != "000" ] && { echo "      dev server up after ${i}s (HTTP $CODE)"; break; }
done

echo "[5/5] wire proof (both sides must agree after rotation)"
echo "--- auth OK (expect Access-Accept + HTTP 200) ---"
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 labpass123
echo "--- auth wrong password (expect Access-Reject + HTTP 401) ---"
python3 scripts/dev/radius_lab_client.py auth abayoj.lek1 wrongpass
echo "--- accounting round-trip ---"
export RADIUS_LAB_SESSION=hfx-rotate-$(date +%s)
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 start
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 interim
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 interim-dup
python3 scripts/dev/radius_lab_client.py acct abayoj.lek1 stop
echo "--- DB-side RADIUS state ---"
bun scripts/dev/verify-radius-state.ts 2>&1 | tail -8
echo ""
echo "ROTATION COMPLETE: both sides carry the same fresh secret (value masked) — wire proof above is the evidence"
