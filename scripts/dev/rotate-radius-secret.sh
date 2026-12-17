#!/usr/bin/env bash
# Rotate the RADIUS REST shared secret without writing it into tracked files.
# Docker Compose and the lab launcher inject the value into FreeRADIUS at runtime.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
ENVF="$ROOT/.env"
SITES="$ROOT/infra/freeradius/etc/sites-enabled/heedfx"

if [[ ! -f "$ENVF" ]]; then
  echo "ERROR: $ENVF is missing; refusing to create an incomplete environment." >&2
  exit 1
fi
if ! grep -q '__RADIUS_REST_SECRET__' "$SITES"; then
  echo "ERROR: FreeRADIUS config template lacks the runtime secret placeholder." >&2
  exit 1
fi

NEW_SECRET="$(openssl rand -hex 24)"
TMP="$(mktemp "${ENVF}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
awk -v secret="$NEW_SECRET" '
  BEGIN { replaced=0 }
  /^RADIUS_REST_SECRET=/ {
    if (!replaced) print "RADIUS_REST_SECRET=" secret
    replaced=1
    next
  }
  { print }
  END { if (!replaced) print "RADIUS_REST_SECRET=" secret }
' "$ENVF" > "$TMP"
chmod --reference="$ENVF" "$TMP"
mv "$TMP" "$ENVF"
trap - EXIT
unset NEW_SECRET

echo "RADIUS_REST_SECRET rotated in .env. Secret value was not printed or written to tracked files."
echo "Maintenance window required: docker compose up -d --force-recreate app freeradius"
echo "For the lab, restart with: bash scripts/dev/start-freeradius-lab.sh"
