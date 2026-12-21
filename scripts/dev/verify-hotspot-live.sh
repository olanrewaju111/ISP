#!/bin/bash
# Captive-portal LIVE verification (Runbook §21 evidence). One shot, idempotent:
#   boot → demo stock → plans board → connect (MikroTik hand-back) → RADIUS
#   wire auth+accounting for the voucher code → reconnect → status → negatives
#   (unknown / unsold / rate-limit) → DB state dump.
set -u
cd /home/z/my-project
J() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

echo "=== [0] boot lab ==="
bash scripts/dev/boot-portal-lab.sh

echo ""
echo "=== [1] demo stock (agent walk-in sale, BR-012 path) ==="
STOCK=$(bun scripts/dev/hotspot-demo-setup.ts)
echo "$STOCK"
CODE_A=$(echo "$STOCK" | J "d['soldCodes'][0]")
CODE_B=$(echo "$STOCK" | J "d['soldCodes'][1]")
CODE_C=$(echo "$STOCK" | J "d['availableCode']")
MAC="AA:BB:CC:DD:EE:12"
XFF="X-Forwarded-For: 10.9.9.1"

echo ""
echo "=== [2] PUBLIC plan board (retail-only projection) ==="
curl -s -H "$XFF" http://127.0.0.1:3000/api/hotspot/plans | python3 -m json.tool | head -30

echo ""
echo "=== [3] connect code B WITH nas=NAS-LKK-01 → redeem + MikroTik hand-back ==="
curl -s -X POST -H "$XFF" -H "Content-Type: application/json" \
  -d "{\"code\":\"$CODE_B\",\"mac\":\"$MAC\",\"ip\":\"10.5.50.23\",\"nas\":\"NAS-LKK-01\",\"dst\":\"http://example.com/welcome\"}" \
  http://127.0.0.1:3000/api/hotspot/connect | python3 -m json.tool

echo ""
echo "=== [4] NAS-side RADIUS wire: auth + accounting AS THE VOUCHER CODE ==="
python3 scripts/dev/radius_lab_client.py auth "$CODE_B" "$CODE_B"
export RADIUS_LAB_SESSION=hs-e2e-$(date +%s)
python3 scripts/dev/radius_lab_client.py acct "$CODE_B" start
python3 scripts/dev/radius_lab_client.py acct "$CODE_B" interim
python3 scripts/dev/radius_lab_client.py acct "$CODE_B" stop

echo ""
echo "=== [5] reconnect: same code + same device (idempotent, BR-015 intact) ==="
curl -s -X POST -H "$XFF" -H "Content-Type: application/json" \
  -d "{\"code\":\"$CODE_B\",\"mac\":\"$MAC\",\"ip\":\"10.5.50.23\",\"nas\":\"NAS-LKK-01\"}" \
  http://127.0.0.1:3000/api/hotspot/connect | python3 -c "import json,sys; d=json.load(sys.stdin); print(json.dumps({'ok': d['ok'], 'outcome': d['data']['outcome'], 'reconnected': d['data']['reconnected'], 'subscriptionReference': d['data']['subscriptionReference'], 'plan': d['data']['plan'] and d['data']['plan']['product']}, indent=2))"

echo ""
echo "=== [6] device status endpoint ==="
curl -s -H "$XFF" "http://127.0.0.1:3000/api/hotspot/status?mac=$MAC&ip=10.5.50.23&nas=NAS-LKK-01" | python3 -m json.tool

echo ""
echo "=== [7] negatives (XFF 10.9.9.9 so buckets stay isolated) ==="
echo "--- unknown code ---"
curl -s -o /tmp/neg1.json -w "HTTP %{http_code}\n" -X POST -H "X-Forwarded-For: 10.9.9.9" -H "Content-Type: application/json" \
  -d '{"code":"HFXV-9999-FFFF-0001","mac":"AA:BB:CC:DD:EE:77"}' http://127.0.0.1:3000/api/hotspot/connect; cat /tmp/neg1.json; echo
echo "--- AVAILABLE (unsold) central stock code ---"
curl -s -o /tmp/neg2.json -w "HTTP %{http_code}\n" -X POST -H "X-Forwarded-For: 10.9.9.9" -H "Content-Type: application/json" \
  -d "{\"code\":\"$CODE_C\",\"mac\":\"AA:BB:CC:DD:EE:77\"}" http://127.0.0.1:3000/api/hotspot/connect; cat /tmp/neg2.json; echo
echo "--- malformed code ---"
curl -s -o /tmp/neg3.json -w "HTTP %{http_code}\n" -X POST -H "X-Forwarded-For: 10.9.9.9" -H "Content-Type: application/json" \
  -d '{"code":"DROP-TABLE-XXX"}' http://127.0.0.1:3000/api/hotspot/connect; cat /tmp/neg3.json; echo
echo "--- rate limit: 11 rapid junk connects (distinct code prefixes → per-IP bucket) → last must be 429 ---"
for i in $(seq 1 11); do
  R=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-Forwarded-For: 10.9.9.8" -H "Content-Type: application/json" \
    -d "{\"code\":\"HFXV-000${i}-0000-0001\"}" http://127.0.0.1:3000/api/hotspot/connect)
  printf "%s " "$R"
done; echo " <- 11th must be 429"

echo ""
echo "=== [8] DB end-to-end state (walk-in customer, device service, subscription, voucher, sessions, audits) ==="
bun scripts/dev/verify-hotspot-state.ts "$MAC" "$CODE_B"
