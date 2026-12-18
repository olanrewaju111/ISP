#!/usr/bin/env bash
# Execution proof for the compose/rotation boot-time seds — no Docker needed.
# Simulates the bridge-stack entrypoint, the lab-stack pin and the rotation
# script's rewrite against scratch copies of the committed raddb tree, then
# asserts boot-safe results (exactly one closing quote per header line — a
# real radiusd refuses `value""` and `value` alike).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ETC="$ROOT/infra/freeradius/etc"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
SECRET_TEST=$(openssl rand -hex 12)   # throwaway value, never the real secret
NAS_SECRET_TEST=$(openssl rand -hex 32) # throwaway NAS secret, never the real secret

# The two-sed secret swap as shipped in the compose entrypoints + rotation script.
# sed 1 swaps value+closing-quote in place; sed 2 repairs quote-less lines.
SECRET_SEDS='s/X-RADIUS-SECRET: [^\"]*\"/X-RADIUS-SECRET: '$SECRET_TEST'\"/; s/X-RADIUS-SECRET: [^\"]*$/X-RADIUS-SECRET: '$SECRET_TEST'\"/'
URI_SEDS_BRIDGE='s|connect_uri = \"[^\"]*\"|connect_uri = \"http://app:3000\"|'
URI_SEDS_LAB='s|connect_uri = \"[^\"]*\"|connect_uri = \"http://127.0.0.1:3000\"|'

fail() { echo "FAIL  $1"; exit 1; }
ok()   { echo "PASS  $1"; }

# ── Scenario 1: bridge stack entrypoint (REST secret + NAS secret + URI)
cp -r "$ETC" "$TMP/bridge"
sed -i -e "$SECRET_SEDS" "$TMP/bridge/sites-enabled/heedfx"
sed -i "s/__NAS_RADIUS_SECRET__/$NAS_SECRET_TEST/g" "$TMP/bridge/clients.conf"
grep -q "secret = $NAS_SECRET_TEST" "$TMP/bridge/clients.conf" || fail "bridge: NAS secret placeholder not injected"
! grep -q "__NAS_RADIUS_SECRET__" "$TMP/bridge/clients.conf" || fail "bridge: NAS placeholder remains"
ok "bridge: physical NAS shared secret injected at runtime"
sed -i -e "$URI_SEDS_BRIDGE" "$TMP/bridge/mods-enabled/rest"

hdrs=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/bridge/sites-enabled/heedfx" || true)
[ "$hdrs" = "2" ] || fail "bridge: expected 2 header lines ending value+ONE quote, got $hdrs"
ok "bridge: both X-RADIUS-SECRET headers swapped in place, exactly one closing quote"

grep -q 'connect_uri = "http://app:3000"' "$TMP/bridge/mods-enabled/rest" || fail "bridge: connect_uri not rewritten"
grep -q 'connect_uri = "http://127.0.0.1' "$TMP/bridge/mods-enabled/rest" && fail "bridge: stale 127.0.0.1 connect_uri remains" || true
ok "bridge: connect_uri -> http://app:3000"

lines=$(grep -c 'X-RADIUS-SECRET' "$TMP/bridge/sites-enabled/heedfx" || true)
[ "$lines" = "2" ] || fail "bridge: unexpected X-RADIUS-SECRET line count $lines"

# ── Scenario 2: idempotence — run the bridge seds a second time
sed -i -e "$SECRET_SEDS" "$TMP/bridge/sites-enabled/heedfx"
sed -i -e "$URI_SEDS_BRIDGE" "$TMP/bridge/mods-enabled/rest"
hdrs2=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/bridge/sites-enabled/heedfx" || true)
[ "$hdrs2" = "2" ] && grep -q 'connect_uri = "http://app:3000"' "$TMP/bridge/mods-enabled/rest" \
  || fail "idempotence broken on second run"
ok "bridge: second run is a no-op (idempotent)"

# ── Scenario 3: repair path — lines corrupted to quote-less shape (pre-G2
#    `.*` damage) must be restored to value+quote by the same sed chain
cp -r "$ETC" "$TMP/repair"
sed -i 's/X-RADIUS-SECRET: [^"]*"/X-RADIUS-SECRET: /' "$TMP/repair/sites-enabled/heedfx"   # simulate corruption (prefix kept, quote gone)
sed -i -e "$SECRET_SEDS" "$TMP/repair/sites-enabled/heedfx"
hdrs3=$(grep -c "X-RADIUS-SECRET: $SECRET_TEST\"$" "$TMP/repair/sites-enabled/heedfx" || true)
[ "$hdrs3" = "2" ] || fail "repair: quote-less lines not restored, got $hdrs3"
ok "repair: quote-less (Unterminated-string shape) lines restored to value+quote"

# ── Scenario 4: lab entrypoint (URI pinned back to host dev server)
cp -r "$ETC" "$TMP/lab"
sed -i -e "$URI_SEDS_LAB" "$TMP/lab/mods-enabled/rest"
grep -q 'connect_uri = "http://127.0.0.1:3000"' "$TMP/lab/mods-enabled/rest" || fail "lab: connect_uri not pinned"
grep -q 'connect_uri = "http://app:3000' "$TMP/lab/mods-enabled/rest" && fail "lab: bridge URI leaked into lab pin" || true
ok "lab: connect_uri pinned back to http://127.0.0.1:3000 (tree self-heals)"

# ── Scenario 5: doubled-quote tripwire (the bug this round fixed) MUST be
#    detectable — prove the old sed produces it and the gate would fire
cp -r "$ETC" "$TMP/oldbug"
sed -i "s/X-RADIUS-SECRET: [^\"]*/X-RADIUS-SECRET: $SECRET_TEST\"/" "$TMP/oldbug/sites-enabled/heedfx"
grep -q 'X-RADIUS-SECRET: [^"]*""' "$TMP/oldbug/sites-enabled/heedfx" \
  || fail "tripwire: old sed no longer reproduces the doubled quote (test stale)"
ok "tripwire: old sed reproduces value\"\" — rotate-radius-secret.sh boot gate would abort on it"

# ── Scenario 6: committed tree untouched by this proof (scratch copies only)
grep -q 'connect_uri = "http://app:3000"' "$ETC/mods-enabled/rest" || fail "committed bridge URI changed?!"
[ "$(grep -c 'X-RADIUS-SECRET' "$ETC/sites-enabled/heedfx")" = "2" ] || fail "committed REST placeholders changed?!"
grep -q 'secret = __NAS_RADIUS_SECRET__' "$ETC/clients.conf" || fail "committed NAS placeholder missing"
# ── Scenario 7: lab launcher must not overwrite its injected NAS secret.
# The old post-injection diff guard copied the placeholder source back over
# the runtime file, silently undoing secret injection before radiusd started.
LAB_SCRIPT="$ROOT/scripts/dev/start-freeradius-lab.sh"
grep -q 'sed -i "s/__NAS_RADIUS_SECRET__/$NAS_RADIUS_SECRET/g"' "$LAB_SCRIPT" \
  || fail "lab: NAS secret injection missing"
if grep -A4 'synced clients.conf and injected runtime NAS secret' "$LAB_SCRIPT" | grep -q 'cp .*infra/freeradius/etc/clients.conf'; then
  fail "lab: destructive post-injection clients.conf copy remains"
fi
ok "lab: runtime NAS secret is not overwritten after injection"

ok "committed raddb tree untouched (proofs ran on scratch copies)"

echo
echo "SED EXECUTION PROOF: 9 PASS / 0 FAIL"
