#!/bin/bash
set -u
cd /home/z/my-project
setsid bash -c 'exec bun run dev >> dev.log 2>&1' < /dev/null > /dev/null 2>&1 &
disown
for i in $(seq 1 30); do
  sleep 2
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 http://localhost:3000/ 2>/dev/null)
  [ "$code" = "200" ] && { echo "server ready"; break; }
done
agent-browser close 2>/dev/null
B="agent-browser"
$B open http://localhost:3000
$B wait --text "Sign in"
$B find text "Adebayo Ogundimu" click
$B wait --text "Operations overview"
echo "--- reports ---"
$B find text "Reports" click
$B wait --text "Agent channel economics"
sleep 2
$B screenshot /tmp/render/ui/40-reports-fixed.png
echo "--- audit ---"
$B find text "Audit Logs" click
$B wait --text "Audit entries"
sleep 1
$B screenshot /tmp/render/ui/41-audit-fixed.png
echo "--- mobile viewport ---"
$B set viewport 390 844
sleep 1
$B screenshot /tmp/render/ui/42-mobile-audit.png
$B find text "Dashboard" click
sleep 1.5
$B screenshot /tmp/render/ui/43-mobile-dashboard.png
$B set viewport 1280 800
echo "--- agent portal (agent role) ---"
$B find role button click --name "Sign out"
sleep 1
$B wait --text "Sign in"
$B find text "Emeka Duru" click
sleep 3
$B screenshot /tmp/render/ui/44-agent-portal.png
echo "--- errors ---"
$B errors | head -8
$B close
