#!/usr/bin/env bash
# §33 deepening-round verification — everything that needs a live server in
# ONE shell (self-started next dev instances are reaped when a tool call
# ends, so server-dependent steps must share a single invocation).
set -u
cd /home/z/my-project

echo "=== 1. start dev server (detached) ==="
rm -f .next/dev/lock
setsid nohup bun run dev >> dev.log 2>&1 < /dev/null &
disown

echo "=== 2. wait for readiness ==="
ready=0
for i in $(seq 1 45); do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 http://localhost:3000/api/auth/me)
  if [ "$code" = "200" ]; then ready=1; echo "ready after ${i}s"; break; fi
  sleep 1
done
[ "$ready" = "1" ] || { echo "SERVER NEVER READY"; exit 1; }

echo "=== 3. login write path (was: readonly database) ==="
curl -s --max-time 30 -c /tmp/hfx-cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"agent.freedomnet@heedfx.ng","password":"demo123"}' \
  -o /tmp/login-body.json -w "loginHTTP=%{http_code}\n"
head -c 120 /tmp/login-body.json; echo

echo "=== 4. live 46-probe regression (verify-agent-sweep) ==="
bun scripts/dev/verify-agent-sweep.ts 2>&1 | tail -3

echo "=== 5. end-day inclusivity probe (date-only to = today) ==="
today=$(date -u +"%Y-%m-%d")
curl -s --max-time 30 -b /tmp/hfx-cookies.txt \
  "http://localhost:3000/api/reports/agent?from=2026-10-01&to=${today}&groupBy=day" \
  -o /tmp/report-today.json -w "reportHTTP=%{http_code}\n"
bun -e '
const r = JSON.parse(require("fs").readFileSync("/tmp/report-today.json", "utf8"));
const d = r.data ?? r;
const lagosToday = new Date(Date.now() + 60*60*1000).toISOString().slice(0,10);
const periods = [...(d.revenue ?? []).map((x: any) => x.period)];
console.log("kpis.vouchersSold =", d.kpis?.vouchersSold, "| last revenue period =", periods.at(-1), "| lagos today =", lagosToday);
console.log("today present in Lagos day buckets =", periods.includes(lagosToday));
'

echo "=== 6. browser walkthrough — agent sign-in, Sales report, screenshots ==="
agent-browser set viewport 1366 900
agent-browser open "https://preview-chat-d4dcb24f-4f2b-4027-a1ba-3d6d8f218605.space-z.ai/agent"
agent-browser wait --load networkidle
agent-browser find role button click --name "Emeka Duru (FreedomNet Hub) Channel Agent" || {
  agent-browser find label "Email" fill "agent.freedomnet@heedfx.ng"
  agent-browser find label "Password" fill "demo123"
  agent-browser find role button click --name "Sign in"
}
agent-browser wait --load networkidle
agent-browser wait 1200
agent-browser find text "Sales report" click
agent-browser wait 1500
agent-browser screenshot /home/z/my-project/download/agent-report-lagos-desktop.png
agent-browser set viewport 390 844
agent-browser wait 800
echo -n "report mobile overflow (want 0): "
agent-browser eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
agent-browser screenshot /home/z/my-project/download/agent-report-mobile-390.png
agent-browser find text "Sign out" click

echo "=== 7. server log tail — any report errors? ==="
rg "GET /api/reports/agent|readonly|Error" dev.log | tail -5
