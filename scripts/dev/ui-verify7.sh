#!/bin/bash
# a40 — /hotspot → /portal sign-in link browser verification: the Code tab
# note, the Account-tab footer and both register-result branches now carry a
# real anchor; clicking must land on /portal with the customer login card.
set -u
cd /home/z/my-project
mkdir -p /tmp/render/ui
B="agent-browser"
$B close 2>/dev/null || true

$B open http://localhost:3000/hotspot
$B wait --text "Heedfx WiFi"
sleep 1.5
$B eval "document.querySelector('nextjs-portal')?.remove()"
sleep 0.5

echo "code-tab portal links:"; $B eval "document.querySelectorAll('a[href=\"/portal\"]').length"
echo "link text:"; $B eval "document.querySelector('a[href=\"/portal\"]')?.textContent"
$B screenshot /tmp/render/ui/a40-hotspot-code-link-1366.png
echo "overflow 1366:"; $B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"

# click-through: Code tab link → /portal login card
$B eval "document.querySelector('a[href=\"/portal\"]')?.click()"
sleep 2.5
echo "after click URL:"; $B eval "window.location.pathname"
echo "login card present:"; $B eval "!!document.querySelector('#portal-email') && document.body.innerText.includes('Sign in') ? 'portal login card' : 'MISSING'"
$B screenshot /tmp/render/ui/a40-portal-login-after-click-1366.png

# back to hotspot — Account tab link
$B open http://localhost:3000/hotspot
$B wait --text "Heedfx WiFi"
sleep 1.5
$B eval "document.querySelector('nextjs-portal')?.remove()"
$B eval "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Account')?.click();'account tab'"
sleep 0.8
echo "account-tab link text:"; $B eval "document.querySelector('a[href=\"/portal\"]')?.textContent"
$B screenshot /tmp/render/ui/a40-hotspot-account-link-1366.png

# mobile 390
$B set viewport 390 844
sleep 1
$B eval "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Code')?.click();'code tab'"
sleep 0.8
$B screenshot /tmp/render/ui/a40-hotspot-code-link-mobile-390.png
echo "overflow 390:"; $B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
$B set viewport 1366 900

echo "=== console errors ==="
$B errors | head -6
$B close
echo "=== done ==="
