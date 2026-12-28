#!/bin/bash
# Heedfx ISP — Flutterwave payment adapter wiring verification (FR-PAY-001..008)
set -u
BASE="http://127.0.0.1:3000"
JAR=/tmp/hfx-finance-cookies.txt
rm -f "$JAR"

step() { echo ""; echo "== $1 =="; }

step "1. Finance login (chinedu.okafor@heedfx.ng)"
curl -s -c "$JAR" -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"chinedu.okafor@heedfx.ng","password":"demo123"}' | head -c 200; echo ""

step "2. GET /api/payments/config — provider registry status"
curl -s -b "$JAR" "$BASE/api/payments/config"; echo ""

step "3. Initiate FLUTTERWAVE payment with NO key wired -> expect 503 PROVIDER_NOT_CONFIGURED guard"
ACCT=$(bun -e 'import {PrismaClient} from "./src/lib/prisma-client"; const db=new PrismaClient(); const a=await db.customerAccount.findFirst({include:{customer:true}}); console.log(a.id); await db.$disconnect();' 2>/dev/null)
echo "demo account: $ACCT"
curl -s -b "$JAR" -o /tmp/flw-guard.json -w "HTTP %{http_code}\n" -X POST "$BASE/api/payments" \
  -H 'Content-Type: application/json' \
  -d "{\"accountId\":\"$ACCT\",\"amountNaira\":5000,\"provider\":\"FLUTTERWAVE\",\"idempotencyKey\":\"verify-suite-flw-guard-001\"}"
cat /tmp/flw-guard.json; echo ""

step "4. Initiate PAYSTACK (simulated) -> expect 201 + checkoutUrl"
curl -s -b "$JAR" -o /tmp/pay-init.json -w "HTTP %{http_code}\n" -X POST "$BASE/api/payments" \
  -H 'Content-Type: application/json' \
  -d "{\"accountId\":\"$ACCT\",\"amountNaira\":7500,\"provider\":\"PAYSTACK\",\"idempotencyKey\":\"verify-suite-001\"}"
cat /tmp/pay-init.json; echo ""
REF=$(python3 -c "import json;print(json.load(open('/tmp/pay-init.json'))['data']['payment']['reference'])" 2>/dev/null)
echo "reference: $REF"

step "5. Wallet balance before settlement"
BAL_BEFORE=$(bun -e 'import {PrismaClient} from "./src/lib/prisma-client"; const db=new PrismaClient(); const a=await db.customerAccount.findFirst({include:{wallet:true}}); console.log(a.wallet.balance); await db.$disconnect();' 2>/dev/null)
echo "wallet: $BAL_BEFORE kobo"

step "6. Confirm simulated payment (console path) -> wallet credited"
curl -s -b "$JAR" -X POST "$BASE/api/payments/confirm" -H 'Content-Type: application/json' -d "{\"reference\":\"$REF\"}"; echo ""

step "7. Duplicate confirm -> deduplicated no-op (FR-PAY-004 / FR-WAL-006)"
curl -s -b "$JAR" -X POST "$BASE/api/payments/confirm" -H 'Content-Type: application/json' -d "{\"reference\":\"$REF\"}"; echo ""

step "8. Webhook WITHOUT verif-hash -> expect 401 SIGNATURE_INVALID"
curl -s -o /tmp/wh1.json -w "HTTP %{http_code}\n" -X POST "$BASE/api/payments/flutterwave/webhook" \
  -H 'Content-Type: application/json' \
  -d '{"event":"charge.completed","data":{"tx_ref":"PAY-000001","status":"successful","amount":5000,"currency":"NGN","id":123456}}'
cat /tmp/wh1.json; echo ""

step "9. Webhook with WRONG verif-hash -> expect 401 SIGNATURE_INVALID"
curl -s -o /tmp/wh2.json -w "HTTP %{http_code}\n" -X POST "$BASE/api/payments/flutterwave/webhook" \
  -H 'Content-Type: application/json' -H 'verif-hash: attacker-forged-hash' \
  -d '{"event":"charge.completed","data":{"tx_ref":"PAY-000001","status":"successful"}}'
cat /tmp/wh2.json; echo ""

step "10. Wallet balance after settlement (should be +75000 kobo over step 5)"
BAL_AFTER=$(bun -e 'import {PrismaClient} from "./src/lib/prisma-client"; const db=new PrismaClient(); const a=await db.customerAccount.findFirst({include:{wallet:true}}); console.log(a.wallet.balance); await db.$disconnect();' 2>/dev/null)
echo "wallet: $BAL_AFTER kobo (before: $BAL_BEFORE, delta: $((BAL_AFTER - BAL_BEFORE)))"
echo ""
echo "SUITE COMPLETE"
