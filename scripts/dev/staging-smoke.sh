#!/bin/bash
# Staging smoke — post-bring-up proof for the production compose stack.
# Auth/config checks are read-only. OTP registration and RADIUS wire tests are
# opt-in because registration creates persistent customer data and RADIUS
# tests require explicitly supplied lab credentials.
#
# Usage:
#   BASE=http://127.0.0.1:3000 bash scripts/dev/staging-smoke.sh
# Env knobs:
#   BASE             app origin (default http://127.0.0.1:3000)
#   EXPECT_OTP_ECHO  1 = dev profile (register MAY echo devVerificationCode,
#                    default 0 = production/staging: echo MUST be absent)
#   RUN_OTP_REGISTRATION=1  opt in to registration (creates a persistent customer)
#   OTP_TEST_EMAIL          disposable, unique address (required for registration test)
#   OTP_TEST_PASSWORD       disposable account password (required for registration test)
#   RUN_RADIUS       1 = prove RADIUS over host UDP 1812 (default 0)
#   RADIUS_TEST_USERNAME/PASSWORD  disposable lab credentials (required when RUN_RADIUS=1)
#   STAFF_EMAIL/STAFF_PASS   super-admin credentials (required)
#   CUSTOMER_EMAIL/CUSTOMER_PASS customer credentials (required)
#   AGENT_EMAIL/AGENT_PASS   agent credentials (required)
set -u
BASE="${BASE:-http://127.0.0.1:3000}"
H='Content-Type: application/json'
PASS=0; FAIL=0
say() { printf '%s\n' "$*"; }
chk() { # chk <name> <ok> <evidence>
  if [ "$2" = "1" ]; then PASS=$((PASS+1)); say "PASS  $1 — $3"; else FAIL=$((FAIL+1)); say "FAIL  $1 — $3"; fi
}
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval(sys.argv[1]))" "$1" 2>/dev/null; }

: "${STAFF_EMAIL:?set STAFF_EMAIL from a trusted secret source}"
: "${STAFF_PASS:?set STAFF_PASS from a trusted secret source}"
: "${CUSTOMER_EMAIL:?set CUSTOMER_EMAIL from a trusted secret source}"
: "${CUSTOMER_PASS:?set CUSTOMER_PASS from a trusted secret source}"
: "${AGENT_EMAIL:?set AGENT_EMAIL from a trusted secret source}"
: "${AGENT_PASS:?set AGENT_PASS from a trusted secret source}"

say "STAGING SMOKE against $BASE (EXPECT_OTP_ECHO=${EXPECT_OTP_ECHO:-0}, RUN_OTP_REGISTRATION=${RUN_OTP_REGISTRATION:-0}, RUN_RADIUS=${RUN_RADIUS:-0})"

# 1. App up (any well-formed API answer — the route is auth-walled) + config shape
UP=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 "$BASE/api/payments/config")
chk "app reachable (well-formed API answer)" "$([ "$UP" != "000" ] && echo 1 || echo 0)" "HTTP $UP"

# 2. Staff auth + Postgres reachability through the app
SC=$(curl -s --max-time 8 -X POST "$BASE/api/auth/login" -H "$H" -d "{\"email\":\"$STAFF_EMAIL\",\"password\":\"$STAFF_PASS\"}" -D - -o /tmp/sm-staff.json | rg -i "set-cookie" | head -1 | cut -d' ' -f2- | tr -d '\r')
chk "staff login" "$([ -n "$SC" ] && echo 1 || echo 0)" "cookie ${SC:0:24}…"
CFG=$(curl -s --max-time 8 -H "Cookie: $SC" "$BASE/api/payments/config")
FLW=$(echo "$CFG" | python3 -c "import json,sys;d=json.load(sys.stdin);p=[x for x in d['data']['providers'] if x['code']=='FLUTTERWAVE'][0];print(p['real'])" 2>/dev/null)
chk "payments config ok:true + Flutterwave adapter real" \
  "$([ "$(echo "$CFG" | jget "d['ok']")" = "True" ] && [ "$FLW" = "True" ] && echo 1 || echo 0)" \
  "providers payload carries the real FLUTTERWAVE entry"
DASH=$(curl -s --max-time 8 -H "Cookie: $SC" "$BASE/api/dashboard")
chk "dashboard 200 (Postgres reachable through app)" \
  "$([ "$(echo "$DASH" | jget "d['ok']")" = "True" ] && echo 1 || echo 0)" \
  "$(echo "$DASH" | head -c 100)…"

# 3. Customer auth (mobile surface) + catalogue
CT=$(curl -s --max-time 8 -X POST "$BASE/api/mobile/auth/login" -H "$H" -d "{\"email\":\"$CUSTOMER_EMAIL\",\"password\":\"$CUSTOMER_PASS\"}" | jget "d['data']['token']")
chk "customer mobile login" "$([ -n "$CT" ] && echo 1 || echo 0)" "token ${CT:0:16}…"
PRODS=$(curl -s --max-time 8 -H "Authorization: Bearer $CT" "$BASE/api/mobile/products")
NP=$(echo "$PRODS" | jget "len(d['data']['products'])")
chk "mobile catalogue served" "$([ "${NP:-0}" -gt 0 ] 2>/dev/null && echo 1 || echo 0)" "$NP product(s)"

# 4. Authz walls live (role isolation survives deployment)
AT=$(curl -s --max-time 8 -X POST "$BASE/api/auth/login" -H "$H" -d "{\"email\":\"$AGENT_EMAIL\",\"password\":\"$AGENT_PASS\"}" -D - -o /dev/null | rg -i "set-cookie" | head -1 | cut -d' ' -f2- | tr -d '\r')
W1=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 -H "Cookie: $AT" "$BASE/api/advertising/billing")
chk "AGENT blocked from advertiser billing (FR-ADV-005 wall)" "$([ "$W1" = "403" ] && echo 1 || echo 0)" "HTTP $W1"
W2=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 -X POST "$BASE/api/advertising" -H "$H" -d '{"action":"CREATE_ADVERTISER","name":"smoke probe"}')
chk "unauthenticated advertising write rejected" "$([ "$W2" = "401" ] && echo 1 || echo 0)" "HTTP $W2"

# 5. OTP echo gate — registration mutates the database, so it is opt-in.
if [ "${RUN_OTP_REGISTRATION:-0}" = "1" ]; then
  : "${OTP_TEST_EMAIL:?set OTP_TEST_EMAIL to a disposable, unique staging address}"
  : "${OTP_TEST_PASSWORD:?set OTP_TEST_PASSWORD for the disposable staging account}"
  REG=$(curl -sS --max-time 8 -X POST "$BASE/api/mobile/auth/register" -H "$H" \
    -d "{\"name\":\"Staging Smoke\",\"email\":\"$OTP_TEST_EMAIL\",\"password\":\"$OTP_TEST_PASSWORD\",\"type\":\"RESIDENTIAL\"}")
  HAS=$(echo "$REG" | rg -c "devVerificationCode" || true)
  if [ "${EXPECT_OTP_ECHO:-0}" = "1" ]; then
    chk "OTP echo present on the DEV profile" "$([ -n "$HAS" ] && echo 1 || echo 0)" "dev profile echoes the code"
  else
    chk "OTP echo ABSENT on the staging profile" "$([ -z "$HAS" ] && echo 1 || echo 0)" "register response carries no devVerificationCode"
  fi
else
  say "SKIP  OTP registration/echo test (set RUN_OTP_REGISTRATION=1 with disposable credentials)"
fi

# 6. RADIUS wire proof — disabled by default and requires explicit lab credentials.
if [ "${RUN_RADIUS:-0}" = "1" ]; then
  : "${RADIUS_TEST_USERNAME:?set RADIUS_TEST_USERNAME for the lab NAS}"
  : "${RADIUS_TEST_PASSWORD:?set RADIUS_TEST_PASSWORD for the lab NAS}"
  if [ -x "$(command -v python3)" ] && [ -f scripts/dev/radius_lab_client.py ]; then
    RA=$(timeout 12 python3 scripts/dev/radius_lab_client.py auth "$RADIUS_TEST_USERNAME" "$RADIUS_TEST_PASSWORD" 2>&1 | rg -c "Access-Accept" || true)
    chk "RADIUS auth over the stack (secret pair agrees)" "$([ -n "$RA" ] && echo 1 || echo 0)" "Access-Accept for supplied lab credentials"
    RR=$(timeout 12 python3 scripts/dev/radius_lab_client.py auth "$RADIUS_TEST_USERNAME" "${RADIUS_TEST_WRONG_PASSWORD:-intentionally-wrong}" 2>&1 | rg -c "Access-Reject" || true)
    chk "RADIUS rejects wrong password" "$([ -n "$RR" ] && echo 1 || echo 0)" "Access-Reject"
  else
    chk "RADIUS test client available" "0" "scripts/dev/radius_lab_client.py or python3 missing"
  fi
else
  say "SKIP  RADIUS wire proof (set RUN_RADIUS=1 with disposable lab credentials)"
fi

say ""
say "SMOKE COMPLETE: $PASS PASS / $FAIL FAIL"
[ "$FAIL" = "0" ]
