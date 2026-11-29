#!/bin/bash
# Corrected mobile journey steps (auto-renew field, service detail usage, support fields,
# register devVerificationCode, paid-product wallet debit)
set -u
BASE="http://127.0.0.1:3000"
H='Content-Type: application/json'
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval(sys.argv[1]))" "$1" 2>/dev/null; }

TOKEN=$(curl -s -X POST "$BASE/api/mobile/auth/login" -H "$H" -d '{"email":"demo.customer@heedfx.test","password":"demo-pass-2026"}' | jget "d['data']['token']")
AUTH="Authorization: Bearer $TOKEN"
echo "logged in: ${TOKEN:0:16}..."

echo ""; echo "== A. Service detail — usage + FUP payload (what usage_screen.dart renders) =="
SERVICE=$(jget "d['data']['services'][0]['id']" < /tmp/m-services.json)
curl -s -H "$AUTH" "$BASE/api/mobile/services/$SERVICE" > /tmp/m-svc.json
python3 -c "
import json
d=json.load(open('/tmp/m-svc.json'))['data']
s=d.get('service', d)
print('service:', s.get('code'), '| subscription usage:', json.dumps(s.get('activeSubscription',{}).get('usage', s.get('activeSubscription',{})))[:300])
"

echo ""; echo "== B. Auto-renew toggle (correct field: enabled) =="
SUB=$(jget "d['data']['subscriptions'][0]['id']" < /tmp/m-subs.json)
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions/$SUB/auto-renew" -d '{"enabled":true}'; echo ""
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions/$SUB/auto-renew" -d '{"enabled":false}'; echo ""

echo ""; echo "== C. PAID plan purchase — atomic wallet debit (FR-WAL-007/008) =="
PRODUCT=$(python3 -c "import json;d=json.load(open('/tmp/m-products.json'));ps=[p for p in d['data']['products'] if p.get('priceNaira',0)>0];print(ps[0]['id'])")
PRICE=$(python3 -c "import json;d=json.load(open('/tmp/m-products.json'));ps=[p for p in d['data']['products'] if p.get('priceNaira',0)>0];print(ps[0]['priceNaira'])")
BEFORE=$(curl -s -H "$AUTH" "$BASE/api/mobile/wallet" | python3 -c "import json,sys;print(json.load(sys.stdin)['data']['money']['balanceNaira'])")
echo "product price: ₦$PRICE | wallet before: ₦$BEFORE"
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions" -d "{\"productId\":\"$PRODUCT\",\"serviceId\":\"$SERVICE\",\"activationMode\":\"NOW\"}" > /tmp/m-buypaid.json
head -c 260 /tmp/m-buypaid.json; echo ""
AFTER=$(curl -s -H "$AUTH" "$BASE/api/mobile/wallet" | python3 -c "import json,sys;print(json.load(sys.stdin)['data']['money']['balanceNaira'])")
echo "wallet after: ₦$AFTER (debited: $((BEFORE - AFTER)))"

echo ""; echo "== D. Support ticket (correct fields: subject/description) =="
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/support" -d '{"subject":"Verification suite ticket","description":"Created by the automated mobile journey run"}' > /tmp/m-ticket.json
head -c 260 /tmp/m-ticket.json; echo ""
TICKET=$(jget "d['data']['ticket']['id']" < /tmp/m-ticket.json)
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/support/$TICKET" -d '{"message":"Reply posted from the app thread view"}' | head -c 200; echo ""
curl -s -H "$AUTH" "$BASE/api/mobile/support/$TICKET" | python3 -c "import json,sys;d=json.load(sys.stdin)['data'];print('ticket detail ok, messages:', len(d.get('ticket',{}).get('messages', d.get('messages',[]))))" 2>/dev/null || curl -s -H "$AUTH" "$BASE/api/mobile/support/$TICKET" | head -c 300

echo ""; echo "== E. Registration verification with devVerificationCode =="
# journey1 §14 already consumed ITS code (single-use proof); §E runs its own
# fresh register -> verify -> login chain so every verify-all run shows the
# happy path deterministically.
REG_EMAIL="verify.suite.b.$(date +%s)@heedfx.test"
curl -s -H "$H" -X POST "$BASE/api/mobile/auth/register" -d "{\"name\":\"Verify Suite B\",\"email\":\"$REG_EMAIL\",\"password\":\"verify-pass-2026\",\"phone\":\"08010000099\",\"type\":\"RESIDENTIAL\"}" > /tmp/m-reg2.json
CODE=$(jget "d['data']['devVerificationCode']" < /tmp/m-reg2.json)
curl -s -H "$H" -X POST "$BASE/api/mobile/auth/verify" -d "{\"email\":\"$REG_EMAIL\",\"code\":\"$CODE\"}"; echo ""
curl -s -H "$H" -X POST "$BASE/api/mobile/auth/login" -d "{\"email\":\"$REG_EMAIL\",\"password\":\"verify-pass-2026\"}" | head -c 160; echo ""
echo ""; echo "CORRECTED STEPS COMPLETE"
