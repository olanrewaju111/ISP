#!/bin/bash
# a39 addendum — staff console "Record agent retail sale" picker (the main run
# clicked a nonexistent "Vouchers" sidebar item; the real label is
# "Voucher Inventory"). Same evidence protocol as ui-verify6.sh.
set -u
cd /home/z/my-project
mkdir -p /tmp/render/ui
B="agent-browser"
$B close 2>/dev/null || true

click_text() { $B eval "(()=>{const el=[...document.querySelectorAll('button,a')].find(b=>b.textContent.trim().startsWith('$1'));el?.click();return el?'clicked $1':'NO MATCH $1'})()" ; }

$B open http://localhost:3000
$B wait --text "Sign in"
$B fill 'input[type="email"]' "adebayo.ogundimu@heedfx.ng"
$B fill 'input[type="password"]' "demo123"
click_text "Sign in"
sleep 3
$B eval "document.querySelector('nextjs-portal')?.remove()"
click_text "Voucher Inventory"
sleep 2
click_text "Record agent sale"
sleep 1.2
echo "disabled stub:"; $B eval "!!document.querySelector('[role=dialog] input[disabled]') ? 'stub present' : 'MISSING'"
$B screenshot /tmp/render/ui/a39-staff-retail-stub-1366.png
$B eval "[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.includes('Select agent'))?.click();'opened agent select'"
sleep 1
$B eval "const o=document.querySelector('[role=option]');const n=document.querySelectorAll('[role=option]').length;o?.click();n+' agent options, first clicked'"
sleep 2
echo "staff retail rows:"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-staff-retail-picker-1366.png
$B fill 'input[placeholder^="Search products"]' "500"
sleep 0.8
echo "staff retail rows after '500':"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-staff-retail-search-500-1366.png
echo "overflow 1366 (staff dialog open):"; $B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
echo "=== console errors ==="
$B errors | head -6
$B close
echo "=== done ==="
