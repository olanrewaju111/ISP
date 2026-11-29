#!/bin/bash
# Second-pass UI verification: the views that need re-checking after fixes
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
sleep 1
$B screenshot /tmp/render/ui/20-dashboard2.png

echo "--- subscriptions ---"
$B find text "Subscriptions" click
$B wait --text "HFX-SUB-"
sleep 1
$B screenshot /tmp/render/ui/21-subscriptions2.png

echo "--- sub detail (Kelechi FUP restricted) ---"
$B find text "HFX-SUB-000009" click
$B wait --text "Lifecycle history"
sleep 1.5
$B screenshot /tmp/render/ui/22-subdetail.png
$B press Escape
sleep 1.5

echo "--- vouchers ---"
$B find text "Voucher Inventory" click
$B wait --text "Central available"
sleep 1
$B screenshot /tmp/render/ui/23-vouchers.png

echo "--- network ---"
$B find text "Network & AAA" click
$B wait --text "Live RADIUS sessions"
sleep 1.5
$B screenshot /tmp/render/ui/24-network.png

echo "--- fup ---"
$B find text "FUP Policies" click
$B wait --text "Restricted subscribers"
sleep 1
$B screenshot /tmp/render/ui/25-fup.png

echo "--- reports ---"
$B find text "Reports" click
$B wait --text "Agent channel economics"
sleep 1.5
$B screenshot /tmp/render/ui/26-reports.png

echo "--- audit ---"
$B find text "Audit Logs" click
$B wait --text "Audit entries"
sleep 1
$B screenshot /tmp/render/ui/27-audit.png

echo "--- finance (payments tab) ---"
$B find text "Wallets & Payments" click
$B wait --text "Wallet liabilities"
sleep 1
$B screenshot /tmp/render/ui/28-finance2.png

echo "--- errors ---"
$B errors
$B console | grep -i error | head -5
echo "--- done ---"
$B close
ls /tmp/render/ui/ | tail -9
