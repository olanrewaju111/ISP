#!/bin/bash
# E2E proof for the creativeImageUrl write-guard fix, against the LIVE dev server.
# 1) login as seeded super-admin  2) upload a real PNG via /api/ads/upload
# 3) CREATE_PLACEMENT with the returned platform path -> must be accepted now
# 4) negative controls: localhost image URL and a platform path as targetUrl
#    must still be rejected (SSRF guard intact).
set -u
BASE=http://127.0.0.1:3000
JAR=/tmp/hfx-guard-e2e-cookies.txt
rm -f "$JAR"

jsonget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);const p=process.argv[1].split(".");let v=o;for(const k of p){v=v?.[k]}console.log(typeof v==="object"?JSON.stringify(v):String(v??""))}catch(e){console.log("PARSE_FAIL:"+s.slice(0,200))}})' "$1"; }

echo "=== 1. login ==="
LC=$(curl -s -o /tmp/guard-login.json -w "%{http_code}" -c "$JAR" -X POST "$BASE/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"adebayo.ogundimu@heedfx.ng","password":"demo123"}')
echo "loginHTTP=$LC user=$(jsonget data.user.name </tmp/guard-login.json)"
[ "$LC" = "200" ] || { echo "LOGIN FAILED"; exit 1; }

echo "=== 2. upload a real banner (1x1 PNG, magic bytes valid) ==="
node -e 'const b=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==","base64");require("fs").writeFileSync("/tmp/guard-e2e.png",b)'
UP=$(curl -s -b "$JAR" -X POST "$BASE/api/ads/upload" -F "file=@/tmp/guard-e2e.png;type=image/png")
echo "$UP" | head -c 300; echo
IMG=$(echo "$UP" | jsonget data.url)
echo "uploaded url = $IMG"
case "$IMG" in /uploads/ads/ad-*.png) echo "UPLOAD SHAPE OK";; *) echo "UNEXPECTED UPLOAD SHAPE"; exit 1;; esac

echo "=== 3. advertiser + campaign + placement with the platform path ==="
TS=$(date +%s)
AD=$(curl -s -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"CREATE_ADVERTISER\",\"name\":\"GuardE2E Adv $TS\"}")
AID=$(echo "$AD" | jsonget data.advertiser.id)
echo "advertiserId=$AID  $(echo "$AD" | head -c 160)"

ACT=$(curl -s -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"UPDATE_ADVERTISER\",\"advertiserId\":\"$AID\",\"status\":\"ACTIVE\"}")
echo "activate -> $(echo "$ACT" | head -c 160)"

CA=$(curl -s -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"CREATE_CAMPAIGN\",\"advertiserId\":\"$AID\",\"name\":\"GuardE2E Camp $TS\",\"pricingModel\":\"CPM\",\"cpmNaira\":50}")
CID=$(echo "$CA" | jsonget data.campaign.id)
echo "campaignId=$CID  $(echo "$CA" | head -c 160)"

PL=$(curl -s -o /tmp/guard-pl.json -w "%{http_code}" -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"CREATE_PLACEMENT\",\"campaignId\":\"$CID\",\"name\":\"GuardE2E Placement $TS\",\"surface\":\"CAPTIVE_PORTAL\",\"creativeImageUrl\":\"$IMG\",\"creativeTitle\":\"Fix proof\",\"creativeBody\":\"Platform path accepted at write time\"}")
echo "CREATE_PLACEMENT(platform path) HTTP=$PL body=$(head -c 200 /tmp/guard-pl.json)"

echo "=== 4. negative controls (must still REJECT) ==="
NEG1=$(curl -s -o /tmp/guard-neg1.json -w "%{http_code}" -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"CREATE_PLACEMENT\",\"campaignId\":\"$CID\",\"name\":\"GuardE2E neg1 $TS\",\"surface\":\"CAPTIVE_PORTAL\",\"creativeImageUrl\":\"http://localhost:3000/uploads/ads/x.png\",\"creativeTitle\":\"n\",\"creativeBody\":\"n\"}")
echo "localhost image URL -> HTTP=$NEG1 body=$(head -c 220 /tmp/guard-neg1.json)"

NEG2=$(curl -s -o /tmp/guard-neg2.json -w "%{http_code}" -b "$JAR" -X POST "$BASE/api/advertising" -H "Content-Type: application/json" \
  -d "{\"action\":\"CREATE_PLACEMENT\",\"campaignId\":\"$CID\",\"name\":\"GuardE2E neg2 $TS\",\"surface\":\"CAPTIVE_PORTAL\",\"targetUrl\":\"$IMG\",\"creativeTitle\":\"n\",\"creativeBody\":\"n\"}")
echo "platform path as targetUrl -> HTTP=$NEG2 body=$(head -c 220 /tmp/guard-neg2.json)"

echo "=== 5. verdict ==="
P201=$([ "$PL" = "201" ] && echo ok || echo FAIL)
N400=$([ "$NEG1" = "400" ] && echo ok || echo FAIL)
T400=$([ "$NEG2" = "400" ] && echo ok || echo FAIL)
echo "platform image path accepted : $P201 (HTTP $PL)"
echo "localhost image rejected     : $N400 (HTTP $NEG1)"
echo "platform targetUrl rejected  : $T400 (HTTP $NEG2)"
[ "$P201$N400$T400" = "okokok" ] || exit 1
echo "E2E PROOF COMPLETE"
