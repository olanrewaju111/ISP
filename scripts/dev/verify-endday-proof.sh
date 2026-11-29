#!/usr/bin/env bash
# Deterministic end-day-inclusivity proof for the Lagos-anchored report window.
set -u
cd /home/z/my-project
rm -f .next/dev/lock
setsid nohup bun run dev >> dev.log 2>&1 < /dev/null &
disown
for i in $(seq 1 45); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:3000/api/auth/me)
  [ "$code" = "200" ] && { echo "ready after ${i}s"; break; }
  sleep 1
done
curl -s --max-time 30 -c /tmp/hfx-c2.txt -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"agent.freedomnet@heedfx.ng","password":"demo123"}' -o /dev/null -w "loginHTTP=%{http_code}\n"

curl -s --max-time 30 -b /tmp/hfx-c2.txt \
  "http://localhost:3000/api/reports/agent?from=2026-10-01&to=2026-11-23&groupBy=day" \
  -o /tmp/rep-a.json -w "to=2026-11-23 HTTP=%{http_code}\n"
curl -s --max-time 30 -b /tmp/hfx-c2.txt \
  "http://localhost:3000/api/reports/agent?from=2026-10-01&to=2026-11-22&groupBy=day" \
  -o /tmp/rep-b.json -w "to=2026-11-22 HTTP=%{http_code}\n"
bun -e '
const read = (p: string) => { const r = JSON.parse(require("fs").readFileSync(p, "utf8")); return r.data ?? r; };
const a = read("/tmp/rep-a.json"), b = read("/tmp/rep-b.json");
const aP = [...(a.revenue ?? []).map((x: any) => x.period)];
const bP = [...(b.revenue ?? []).map((x: any) => x.period)];
console.log("sold(to=2026-11-23) =", a.kpis.vouchersSold, "| sold(to=2026-11-22) =", b.kpis.vouchersSold);
console.log("Nov-23 delta =", a.kpis.vouchersSold - b.kpis.vouchersSold, "(> 0 proves the end Lagos day is INCLUDED; old UTC-midnight code gave 0)");
console.log("last bucket A =", aP.at(-1), "| last bucket B =", bP.at(-1));
'
