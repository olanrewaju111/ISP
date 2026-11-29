#!/bin/bash
# One-shot UI verification: start server, drive the UI, screenshot everything.
set -u
cd /home/z/my-project
mkdir -p /tmp/render/ui

# 1. Start dev server
setsid bash -c 'exec bun run dev >> dev.log 2>&1' < /dev/null > /dev/null 2>&1 &
disown
for i in $(seq 1 30); do
  sleep 2
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 http://localhost:3000/ 2>/dev/null)
  [ "$code" = "200" ] && { echo "server ready"; break; }
done

agent-browser close 2>/dev/null
B="agent-browser"

echo "--- login page ---"
$B open http://localhost:3000
$B wait --text "Sign in"
$B screenshot /tmp/render/ui/01-login.png

echo "--- login as super admin ---"
$B find text "Adebayo Ogundimu" click
$B wait --text "Operations overview"
$B screenshot /tmp/render/ui/02-dashboard.png

echo "--- customers view ---"
$B find text "Customers" click
$B wait --text "HFX-C-"
sleep 1
$B screenshot /tmp/render/ui/03-customers.png

echo "--- customer detail sheet ---"
$B find text "Kelechi Obi" click
$B wait --text "Possible duplicate"
sleep 1
$B screenshot /tmp/render/ui/04-customer-detail.png
$B press Escape

echo "--- subscriptions view ---"
$B find text "Subscriptions" click
$B wait --text "HFX-SUB-"
sleep 1
$B screenshot /tmp/render/ui/05-subscriptions.png

echo "--- open subscription detail ---"
$B find text "HFX-SUB-000009" click
$B wait --text "Lifecycle history"
sleep 1
$B screenshot /tmp/render/ui/06-subscription-detail.png
$B press Escape

echo "--- vouchers view ---"
$B find text "Voucher Inventory" click
$B wait --text "Central available"
sleep 1
$B screenshot /tmp/render/ui/07-vouchers.png

echo "--- finance view ---"
$B find text "Wallets & Payments" click
$B wait --text "Wallet liabilities"
sleep 1
$B screenshot /tmp/render/ui/08-finance.png

echo "--- network view ---"
$B find text "Network & AAA" click
$B wait --text "NAS"
sleep 1.5
$B screenshot /tmp/render/ui/09-network.png

echo "--- FUP view ---"
$B find text "FUP Policies" click
$B wait --text "Restricted subscribers"
sleep 1
$B screenshot /tmp/render/ui/10-fup.png

echo "--- support view ---"
$B find text "Customer Support" click
$B wait --text "Speed reduced"
sleep 1
$B screenshot /tmp/render/ui/11-support.png

echo "--- reports view ---"
$B find text "Reports" click
$B wait --text "Agent channel economics"
sleep 1.5
$B screenshot /tmp/render/ui/12-reports.png

echo "--- run processors from topbar ---"
$B find role button click --name "Run processors"
sleep 4
$B screenshot /tmp/render/ui/13-processors.png

echo "--- audit view ---"
$B find text "Audit Logs" click
$B wait --text "Audit entries"
sleep 1
$B screenshot /tmp/render/ui/14-audit.png

echo "--- console errors ---"
$B errors

echo "--- done ---"
$B close
ls -la /tmp/render/ui/
