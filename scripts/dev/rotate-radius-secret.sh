#!/usr/bin/env bash
# Rotate only the FreeRADIUS <-> platform REST secret.
# NAS_RADIUS_SECRET is deliberately not rotated here: its encrypted NAS DB
# record and every physical RouterOS client must change in a coordinated window.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
ENVF="$ROOT/.env"
SITES="$ROOT/infra/freeradius/etc/sites-enabled/heedfx"

[[ -f "$ENVF" ]] || { echo "ERROR: $ENVF is missing; refusing to create an incomplete environment." >&2; exit 1; }
grep -q '__RADIUS_REST_SECRET__' "$SITES" || { echo "ERROR: REST placeholder missing." >&2; exit 1; }

REST_SECRET="$(openssl rand -hex 24)"
TMP="$(mktemp "${ENVF}.XXXXXX")"
trap 'rm -f "$TMP"; unset REST_SECRET' EXIT

awk -v rest="$REST_SECRET" '
  BEGIN { r=0 }
  /^RADIUS_REST_SECRET=/ { if (!r) print "RADIUS_REST_SECRET=" rest; r=1; next }
  { print }
  END { if (!r) print "RADIUS_REST_SECRET=" rest }
' "$ENVF" > "$TMP"
chmod --reference="$ENVF" "$TMP"
mv "$TMP" "$ENVF"
trap - EXIT
unset REST_SECRET

echo "RADIUS_REST_SECRET rotated in .env. NAS_RADIUS_SECRET and encrypted NAS records were not changed."
echo "Recreate the app and FreeRADIUS containers to inject the new REST secret:"
echo "  docker compose up -d --force-recreate app freeradius"
echo "For the lab, restart with: bash scripts/dev/start-freeradius-lab.sh"
echo "To rotate a physical NAS secret, coordinate Admin → Network coaSecret and the RouterOS /radius secret, regenerate the clients file, then restart FreeRADIUS."
