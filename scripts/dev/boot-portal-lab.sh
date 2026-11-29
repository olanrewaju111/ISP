#!/bin/bash
# Boot the captive-portal lab (Next.js + FreeRADIUS) idempotently — reuse live
# processes, start what is missing. Fast when everything is already up.
# Sandbox VMs recycle running processes between sessions; the SQLite DB and
# files persist, so this is safe to re-run before every verification step.
set -u
cd /home/z/my-project
ROOT=/home/z/my-project

# .env self-heal — keep BOTH lab secrets aligned (Runbook §2 table + committed
# infra tree): the FreeRADIUS runtime copy is synced FROM infra, so .env must
# match the committed value or every authorize call 401s on the REST hop.
if ! grep -q "^RADIUS_REST_SECRET=" .env 2>/dev/null; then
  printf 'RADIUS_REST_SECRET=69cb0a6d79e9ec2dc097d6e99b9b31089528d62ede9246ef\n' >> .env
  echo ".env repaired with the committed lab REST secret"
fi
SECRET=$(grep "^RADIUS_REST_SECRET=" .env | cut -d= -f2)
COMMITTED=$(grep -o "X-RADIUS-SECRET: [a-f0-9]*" infra/freeradius/etc/sites-enabled/heedfx | head -1 | cut -d' ' -f2)
if [ -n "$COMMITTED" ] && [ "$SECRET" != "$COMMITTED" ]; then
  sed -i "s/^RADIUS_REST_SECRET=.*/RADIUS_REST_SECRET=$COMMITTED/" .env
  echo ".env REST secret re-aligned with the committed infra value"
  RESTART_APP=1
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
