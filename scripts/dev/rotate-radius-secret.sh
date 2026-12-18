#!/usr/bin/env bash
# Rotate the RADIUS REST shared secret and physical NAS<->FreeRADIUS secret.
# Values are stored only in local .env; tracked config uses runtime placeholders.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
ENVF="$ROOT/.env"
SITES="$ROOT/infra/freeradius/etc/sites-enabled/heedfx"
CLIENTS="$ROOT/infra/freeradius/etc/clients.conf"

[[ -f "$ENVF" ]] || { echo "ERROR: $ENVF is missing; refusing to create an incomplete environment." >&2; exit 1; }
grep -q '__RADIUS_REST_SECRET__' "$SITES" || { echo "ERROR: REST placeholder missing." >&2; exit 1; }
grep -q '__NAS_RADIUS_SECRET__' "$CLIENTS" || { echo "ERROR: NAS placeholder missing." >&2; exit 1; }

REST_SECRET="$(openssl rand -hex 24)"
NAS_SECRET="$(openssl rand -hex 32)"
TMP="$(mktemp "${ENVF}.XXXXXX")"
trap 'rm -f "$TMP"; unset REST_SECRET NAS_SECRET' EXIT

awk -v rest="$REST_SECRET" -v nas="$NAS_SECRET" '
  BEGIN { r=0; n=0 }
  /^RADIUS_REST_SECRET=/ { if (!r) print "RADIUS_REST_SECRET=" rest; r=1; next }
  /^NAS_RADIUS_SECRET=/ { if (!n) print "NAS_RADIUS_SECRET=" nas; n=1; next }
  { print }
  END {
    if (!r) print "RADIUS_REST_SECRET=" rest
    if (!n) print "NAS_RADIUS_SECRET=" nas
  }
' "$ENVF" > "$TMP"
chmod --reference="$ENVF" "$TMP"
mv "$TMP" "$ENVF"
trap - EXIT
unset REST_SECRET NAS_SECRET

echo "RADIUS_REST_SECRET and NAS_RADIUS_SECRET rotated in .env. Values were not printed or written to tracked files."
echo "Update the MikroTik /radius client secret to match NAS_RADIUS_SECRET before restarting FreeRADIUS."
echo "Then recreate: docker compose up -d --force-recreate app freeradius"
echo "For the lab, restart with: bash scripts/dev/start-freeradius-lab.sh"
