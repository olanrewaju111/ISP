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
echo "--- subscription detail (FUP counters) ---"
$B find text "Subscriptions" click
$B wait --text "HFX-SUB-"
$B find text "HFX-SUB-000009" click
$B wait --text "Lifecycle history"
sleep 1.5
$B screenshot /tmp/render/ui/30-subdetail-fixed.png
$B press Escape
sleep 2
echo "--- finance ---"
$B find text "Wallets & Payments" click
$B wait --text "Awaiting callback"
sleep 1.5
$B screenshot /tmp/render/ui/31-finance-fixed.png
echo "--- sidebar check (no duplicate Agent Portal) ---"
$B screenshot /tmp/render/ui/32-sidebar-fixed.png
echo "--- console errors ---"
$B errors | head -6
$B console | grep -ci "error" || true
$B close
