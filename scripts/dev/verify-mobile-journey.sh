#!/bin/bash
# Heedfx ISP — Phase 4 customer mobile app: full API journey verification (UI-UX §6)
set -u
BASE="http://127.0.0.1:3000"
H='Content-Type: application/json'
step() { echo ""; echo "== $1 =="; }
jget() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval(sys.argv[1]))" "$1" 2>/dev/null; }

step "1. Login (demo.customer@heedfx.test)"
TOKEN=$(curl -s -X POST "$BASE/api/mobile/auth/login" -H "$H" -d '{"email":"demo.customer@heedfx.test","password":"demo-pass-2026","deviceLabel":"verify-suite"}' | jget "d['data']['token']")
echo "token: ${TOKEN:0:24}..."
AUTH="Authorization: Bearer $TOKEN"

step "2. GET /api/mobile/home (dashboard: wallet, subs, usage, promos)"
curl -s -H "$AUTH" "$BASE/api/mobile/home" | head -c 700; echo ""

step "3. GET /api/mobile/services + /api/mobile/products"
curl -s -H "$AUTH" "$BASE/api/mobile/services" > /tmp/m-services.json
python3 -c "import json;d=json.load(open('/tmp/m-services.json'));print(json.dumps(d['data'])[:400])"
curl -s -H "$AUTH" "$BASE/api/mobile/products" > /tmp/m-products.json
python3 -c "import json;d=json.load(open('/tmp/m-products.json'));ps=d['data']['products'];print('products:',len(ps));print([p['code'] for p in ps][:6])"

step "4. GET /api/mobile/wallet"
curl -s -H "$AUTH" "$BASE/api/mobile/wallet" | head -c 400; echo ""

step "5. Wallet fund via FLUTTERWAVE (no key) -> 503 guard; then PAYSTACK sim -> PENDING"
curl -s -o /tmp/m-fund-flw.json -w "FLW: HTTP %{http_code}\n" -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/wallet/fund" -d '{"amountNaira":2000,"provider":"FLUTTERWAVE"}'
head -c 220 /tmp/m-fund-flw.json; echo ""
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/wallet/fund" -d '{"amountNaira":2000,"provider":"PAYSTACK"}' > /tmp/m-fund.json
head -c 300 /tmp/m-fund.json; echo ""

step "6. Buy plan NOW (wallet-funded) — pick product + service"
SERVICE=$(python3 -c "import json;d=json.load(open('/tmp/m-services.json'));print(d['data']['services'][0]['id'])")
PRODUCT=$(python3 -c "import json;d=json.load(open('/tmp/m-products.json'));ps=[p for p in d['data']['products']];print(ps[0]['id'])")
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions" -d "{\"productId\":\"$PRODUCT\",\"serviceId\":\"$SERVICE\",\"activationMode\":\"NOW\"}" > /tmp/m-buy.json
head -c 500 /tmp/m-buy.json; echo ""

step "7. Scheduled activation (UI-UX §6.7 schedule options)"
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions" -d "{\"productId\":\"$PRODUCT\",\"serviceId\":\"$SERVICE\",\"activationMode\":\"SCHEDULED\",\"scheduledActivationTime\":\"2026-12-01T00:00:00.000Z\"}" | head -c 400; echo ""

step "8. GET /api/mobile/subscriptions + auto-renew toggle (UI-UX §6.9)"
curl -s -H "$AUTH" "$BASE/api/mobile/subscriptions" > /tmp/m-subs.json
SUB=$(python3 -c "import json;d=json.load(open('/tmp/m-subs.json'));print(d['data']['subscriptions'][0]['id'])")
echo "subscriptions: $(python3 -c "import json;d=json.load(open('/tmp/m-subs.json'));print(len(d['data']['subscriptions']))")"
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions/$SUB/auto-renew" -d '{"autoRenew":true}'; echo ""

step "9. Usage + FUP (UI-UX §6.10/6.11)"
curl -s -H "$AUTH" "$BASE/api/mobile/usage" | head -c 400; echo ""

step "10. Payments history (UI-UX §6.13)"
curl -s -H "$AUTH" "$BASE/api/mobile/payments" | python3 -c "import json,sys;d=json.load(sys.stdin);print('payments:',len(d['data']['payments']))"

step "11. Promotions (UI-UX §6.12) + notifications"
curl -s -H "$AUTH" "$BASE/api/mobile/promotions" | python3 -c "import json,sys;d=json.load(sys.stdin);print('promotions:',len(d['data'].get('promotions',[])))"
curl -s -H "$AUTH" "$BASE/api/mobile/notifications" | python3 -c "import json,sys;d=json.load(sys.stdin);print('notifications:',len(d['data'].get('notifications',[])))"

step "12. Support: create ticket + thread (UI-UX §6.14)"
curl -s -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/support" -d '{"subject":"Verification suite ticket","description":"Created by the automated mobile journey run"}' > /tmp/m-ticket.json
head -c 300 /tmp/m-ticket.json; echo ""
TICKET=$(python3 -c "import json;print(json.load(open('/tmp/m-ticket.json'))['data']['ticket']['id'])")
curl -s -H "$AUTH" "$BASE/api/mobile/support/$TICKET" | head -c 300; echo ""

step "13. Cross-tenant guard (FR-CUS-010): buy on a service NOT owned -> 404"
OTHER=$(bun -e 'import {PrismaClient} from "./src/lib/prisma-client"; const db=new PrismaClient(); const a=await db.customerAccount.findFirst({where:{accountNumber:{not:"HFX-A-0001"}}}); const s=await db.service.findFirst({where:{customerAccountId:a.id}}); console.log(s.id); await db.$disconnect();' 2>/dev/null)
curl -s -o /tmp/m-cross.json -w "HTTP %{http_code}\n" -H "$AUTH" -H "$H" -X POST "$BASE/api/mobile/subscriptions" -d "{\"productId\":\"$PRODUCT\",\"serviceId\":\"$OTHER\",\"activationMode\":\"NOW\"}"
head -c 200 /tmp/m-cross.json; echo ""

step "14. Self-registration + contact verification (UI-UX §6.3 onboarding)"
REG_EMAIL="verify.suite.$(date +%s)@heedfx.test"
echo "$REG_EMAIL" > /tmp/m-reg-email
curl -s -H "$H" -X POST "$BASE/api/mobile/auth/register" -d "{\"name\":\"Verify Suite\",\"email\":\"$REG_EMAIL\",\"password\":\"verify-pass-2026\",\"phone\":\"08010000099\",\"type\":\"RESIDENTIAL\"}" > /tmp/m-reg.json
head -c 400 /tmp/m-reg.json; echo ""
CODE=$(jget "d['data']['devVerificationCode']" < /tmp/m-reg.json)
if [ -n "$CODE" ]; then
  curl -s -H "$H" -X POST "$BASE/api/mobile/auth/verify" -d "{\"email\":\"$REG_EMAIL\",\"code\":\"$CODE\"}"; echo ""
else
  echo "(no dev verification code returned — check register response above)"
fi

echo ""; echo "MOBILE JOURNEY SUITE COMPLETE"
