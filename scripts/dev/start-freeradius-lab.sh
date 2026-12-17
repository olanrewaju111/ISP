#!/bin/bash
# Start (or reuse) the FreeRADIUS 3.2 lab — same lifecycle discipline as
# load/boot.sh: reuse a live process, otherwise start one detached with
# setsid so it survives the calling tool session.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# Resolve the deployment secret from the environment or .env; never log it.
if [[ -z "${RADIUS_REST_SECRET:-}" && -f "$ROOT/.env" ]]; then
  RADIUS_REST_SECRET="$(sed -n 's/^RADIUS_REST_SECRET=//p' "$ROOT/.env" | tail -n 1 | tr -d "\"'[:space:]")"
fi
if [[ ! "${RADIUS_REST_SECRET:-}" =~ ^[0-9a-fA-F]{48}$ ]]; then
  echo "ERROR: Set RADIUS_REST_SECRET to a 48-character hex value in .env or environment." >&2
  exit 1
fi
export RADIUS_REST_SECRET

if pgrep -x freeradius > /dev/null; then
  echo "freeradius already up"
  exit 0
fi

# Deployed lab config must carry the rotated platform REST secret (Runbook §9):
# the source of truth is infra/freeradius/etc; the runtime copy is .freeradius-lab/raddb.
cp "$ROOT/infra/freeradius/etc/sites-enabled/heedfx" "$ROOT/.freeradius-lab/raddb/sites-enabled/heedfx"
sed -i "s/__RADIUS_REST_SECRET__/$RADIUS_REST_SECRET/g" "$ROOT/.freeradius-lab/raddb/sites-enabled/heedfx"
echo "synced sites-enabled/heedfx and injected runtime REST secret"

if [[ -z "${NAS_RADIUS_SECRET:-}" && -f "$ROOT/.env" ]]; then
  NAS_RADIUS_SECRET="$(sed -n 's/^NAS_RADIUS_SECRET=//p' "$ROOT/.env" | tail -n 1 | tr -d "\"'[:space:]")"
fi
if [[ ! "${NAS_RADIUS_SECRET:-}" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "ERROR: Set NAS_RADIUS_SECRET to a 64-character hex value in .env or environment." >&2
  exit 1
fi
export NAS_RADIUS_SECRET
cp "$ROOT/infra/freeradius/etc/clients.conf" "$ROOT/.freeradius-lab/raddb/clients.conf"
sed -i "s/__NAS_RADIUS_SECRET__/$NAS_RADIUS_SECRET/g" "$ROOT/.freeradius-lab/raddb/clients.conf"
echo "synced clients.conf and injected runtime NAS secret"

# Same guard for the client list (NAS pins) — the §23 physical-NAS stanza lives
# in the committed tree and must reach the runtime copy on every (re)start.
if ! diff -q "$ROOT/infra/freeradius/etc/clients.conf" "$ROOT/.freeradius-lab/raddb/clients.conf" > /dev/null 2>&1; then
  cp "$ROOT/infra/freeradius/etc/clients.conf" "$ROOT/.freeradius-lab/raddb/clients.conf"
  echo "synced clients.conf from infra (NAS pin guard)"
fi

LD_LIBRARY_PATH=$ROOT/.freeradius-lab/root/usr/lib/freeradius:$ROOT/.freeradius-lab/root/usr/lib/x86_64-linux-gnu:$ROOT/.freeradius-lab/root/lib/x86_64-linux-gnu \
  setsid $ROOT/.freeradius-lab/root/usr/sbin/freeradius -X -d $ROOT/.freeradius-lab/raddb -D $ROOT/.freeradius-lab/root/usr/share/freeradius > /tmp/freeradius.log 2>&1 < /dev/null & disown

for i in $(seq 1 20); do
  sleep 1
  grep -q "Ready to process requests" /tmp/freeradius.log && { echo "ready after ${i}s"; exit 0; }
done
echo "FREERADIUS NOT READY:"
tail -5 /tmp/freeradius.log
exit 1
