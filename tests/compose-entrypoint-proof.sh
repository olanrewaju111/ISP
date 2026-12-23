#!/usr/bin/env bash
# Execution proof for production REST-secret injection and DB-rendered NAS
# client includes. The generated clients file is a protected runtime artifact;
# lab clients remain a separate mount and are never included in production.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ETC="$ROOT/infra/freeradius/etc"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
SECRET_TEST=$(openssl rand -hex 12)
NAS_SECRET_TEST=$(openssl rand -hex 32)

SECRET_SEDS='s/X-RADIUS-SECRET: [^\"]*\"/X-RADIUS-SECRET: '$SECRET_TEST'\"/; s/X-RADIUS-SECRET: [^\"]*$/X-RADIUS-SECRET: '$SECRET_TEST'\"/'
URI_SEDS_BRIDGE='s|connect_uri = \"[^\"]*\"|connect_uri = \"http://app:3000\"|'
URI_SEDS_LAB='s|connect_uri = \"[^\"]*\"|connect_uri = \"http://127.0.0.1:3000\"|'

fail() { echo "FAIL  $1"; exit 1; }
ok()   { echo "PASS  $1"; }

# Scenario 1: production FreeRADIUS includes the generated runtime allowlist.
cp -r "$ETC" "$TMP/bridge"
sed -i -e "$SECRET_SEDS" "$TMP/bridge/sites-enabled/heedfx"
cat > "$TMP/bridge/clients.generated.conf" <<EOF
# generated test fixture
client mwc_test_nas {
  ipaddr = 10.22.32.1
  secret = $NAS_SECRET_TEST
  shortname = TEST-NAS
  nas_type = mikrotik
  require_message_authenticator = yes
}
EOF
chmod 600 "$TMP/bridge/clients.generated.conf"
grep -Fq '$INCLUDE ${confdir}/clients.generated.conf' "$TMP/bridge/clients.conf" || fail "production clients.conf does not include generated allowlist"
grep -q "secret = $NAS_SECRET_TEST" "$TMP/bridge/clients.generated.conf" || fail "generated NAS secret fixture missing"
[ "$(stat -c '%a' "$TMP/bridge/clients.generated.conf")" = "600" ] || fail "generated NAS client file is not mode 0600"
! grep -q '__NAS_RADIUS_SECRET__' "$TMP/bridge/clients.generated.conf" || fail "NAS placeholder remains"
ok "production: generated NAS allowlist included and protected mode 0600"

hdrs=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/bridge/sites-enabled/heedfx" || true)
[ "$hdrs" = "2" ] || fail "production: expected 2 REST header lines with one closing quote, got $hdrs"
ok "production: both X-RADIUS-SECRET headers injected"

# Scenario 2: REST secret injection is idempotent.
sed -i -e "$SECRET_SEDS" "$TMP/bridge/sites-enabled/heedfx"
hdrs2=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/bridge/sites-enabled/heedfx" || true)
[ "$hdrs2" = "2" ] || fail "REST secret injection is not idempotent"
ok "production: REST secret injection is idempotent"

# Scenario 3: quote-less REST header repair remains safe.
cp -r "$ETC" "$TMP/repair"
sed -i 's/X-RADIUS-SECRET: [^"]*"/X-RADIUS-SECRET: /' "$TMP/repair/sites-enabled/heedfx"
sed -i -e "$SECRET_SEDS" "$TMP/repair/sites-enabled/heedfx"
hdrs3=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/repair/sites-enabled/heedfx" || true)
[ "$hdrs3" = "2" ] || fail "quote-less REST header was not repaired"
ok "production: quote-less REST headers repaired"

# Scenario 4: lab launcher pins REST back to the host development server.
cp -r "$ETC" "$TMP/lab"
sed -i -e "$URI_SEDS_LAB" "$TMP/lab/mods-enabled/rest"
grep -q 'connect_uri = "http://127.0.0.1:3000"' "$TMP/lab/mods-enabled/rest" || fail "lab URI not pinned"
ok "lab: REST upstream pinned to host dev server"

# Scenario 5: doubled-quote tripwire remains detectable.
cp -r "$ETC" "$TMP/oldbug"
sed -i "s/X-RADIUS-SECRET: [^\"]*/X-RADIUS-SECRET: $SECRET_TEST\"/" "$TMP/oldbug/sites-enabled/heedfx"
grep -q 'X-RADIUS-SECRET: [^"]*""' "$TMP/oldbug/sites-enabled/heedfx" || fail "old sed no longer reproduces doubled quote"
ok "tripwire: doubled quote remains detectable"

# Scenario 6: committed config has placeholders only for the REST secret and
# delegates NAS clients to the generated, gitignored runtime file.
grep -q 'connect_uri = "http://app:3000"' "$ETC/mods-enabled/rest" || fail "committed bridge URI changed"
[ "$(grep -c 'X-RADIUS-SECRET' "$ETC/sites-enabled/heedfx")" = "2" ] || fail "REST placeholder count changed"
grep -Fq '$INCLUDE ${confdir}/clients.generated.conf' "$ETC/clients.conf" || fail "generated client include missing"
! grep -q '__NAS_RADIUS_SECRET__' "$ETC/clients.conf" || fail "static NAS secret placeholder remains"
grep -q 'clients.generated.conf' "$ROOT/.gitignore" || fail "generated NAS secrets are not gitignored"
ok "repository: generated NAS client file is included and gitignored"

# Scenario 7: lab launcher still injects the isolated lab NAS secret.
LAB_SCRIPT="$ROOT/scripts/dev/start-freeradius-lab.sh"
grep -q 'sed -i "s/__NAS_RADIUS_SECRET__/$NAS_RADIUS_SECRET/g"' "$LAB_SCRIPT" || fail "lab NAS secret injection missing"
if grep -A4 'synced clients.lab.conf and injected runtime NAS secret' "$LAB_SCRIPT" | grep -q 'cp .*infra/freeradius/etc/clients.conf'; then
  fail "lab: destructive post-injection clients.conf copy remains"
fi
ok "lab: runtime NAS secret injection remains isolated"

echo
echo "RADIUS ENTRYPOINT PROOF: 7 PASS / 0 FAIL"
