#!/bin/bash
# Boot the captive-portal lab (Next.js + FreeRADIUS) idempotently — reuse live
# processes, start what is missing. Fast when everything is already up.
# Sandbox VMs recycle running processes between sessions; the SQLite DB and
# files persist, so this is safe to re-run before every verification step.
set -u
cd /home/z/my-project
ROOT=/home/z/my-project

# Never seed a known or committed shared secret. Lab startup requires operator-generated values.
if [ ! -f .env ]; then echo "ERROR: create .env and set independent RADIUS_REST_SECRET (48 hex) and NAS_RADIUS_SECRET (64 hex)." >&2; exit 1; fi
SECRET=$(sed -n 's/^RADIUS_REST_SECRET=//p' .env | tail -n 1 | tr -d "\"'[:space:]")
NAS_SECRET=$(sed -n 's/^NAS_RADIUS_SECRET=//p' .env | tail -n 1 | tr -d "\"'[:space:]")
if [[ ! "$SECRET" =~ ^[0-9a-fA-F]{48}$ || ! "$NAS_SECRET" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "ERROR: .env must contain operator-generated RADIUS_REST_SECRET (48 hex) and NAS_RADIUS_SECRET (64 hex)." >&2
  exit 1
fi

if [ "${RESTART_APP:-0}" = "1" ] || ! curl -s -o /dev/null --max-time 3 http://127.0.0.1:3000/api/payments/config; then
  pkill -f "next dev -p 3000" 2>/dev/null; pkill -f "bun run dev" 2>/dev/null; sleep 1
  setsid bash -c 'exec bun run dev > dev.log 2>&1 < /dev/null' & disown
  for i in $(seq 1 45); do
    sleep 1
    CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3000/api/payments/config 2>/dev/null)
    [ "$CODE" != "000" ] && { echo "app up after ${i}s (HTTP $CODE)"; break; }
  done
else
  echo "app already up"
fi

if ! pgrep -x freeradius > /dev/null; then
  bash $ROOT/scripts/dev/start-freeradius-lab.sh
else
  echo "freeradius already up"
fi

# Service secret sometimes needs reprovisioning after a DB reset (Runbook §2)
curl -s -X POST http://127.0.0.1:3000/api/aaa/radius/authorize \
  -H "Content-Type: application/json" -H "X-RADIUS-SECRET: $SECRET" \
  -d '{"userName":"abayoj.lek1","password":"labpass123","nasIdentifier":"unknown-nas"}' \
  | grep -q '"accept":true' || bun scripts/dev/radius-demo-setup.ts
echo "boot complete"
