#!/bin/bash
# a39 — searchable product pickers browser verification (§38 pattern folded
# into the wholesale-purchase / retail-sale dialogs, agent portal + staff
# console). All icon-buttons are clicked via eval (the CLI's find text engine
# does not match buttons whose text node follows an svg icon); screenshots land
# in /tmp/render/ui; option counts + overflow metrics print for the RUNBOOK.
set -u
cd /home/z/my-project
mkdir -p /tmp/render/ui
B="agent-browser"
$B close 2>/dev/null || true

click_text() { $B eval "[...document.querySelectorAll('button,a')].find(b=>b.textContent.trim().startsWith('$1'))?.click();'$1'" ; }

echo "=== agent portal (Emeka Duru) ==="
$B open http://localhost:3000
$B wait --text "Sign in"
click_text "Emeka Duru"
sleep 4
$B eval "document.querySelector('nextjs-portal')?.remove()"
sleep 1

# ---- wholesale purchase dialog ----
click_text "Buy wholesale stock"
sleep 1.5
echo "wholesale rows (all):"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-agent-wholesale-picker-1366.png
$B fill 'input[placeholder^="Search products"]' "gb"
sleep 0.8
echo "wholesale rows after 'gb':"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-agent-wholesale-search-gb-1366.png
$B eval "document.querySelector('[role=dialog] [role=radio]')?.click()"
sleep 0.5
$B screenshot /tmp/render/ui/a39-agent-wholesale-selected-1366.png
$B fill 'input[placeholder^="Search products"]' "zzz"
sleep 0.6
echo "no-match copy:"; $B eval "document.querySelector('[role=dialog]')?.innerText.includes('No product matches') ? 'visible' : 'MISSING'"
$B screenshot /tmp/render/ui/a39-agent-wholesale-nomatch-1366.png
click_text "Cancel"
sleep 0.8

# ---- record retail sale dialog ----
click_text "Record sale"
sleep 1.5
echo "retail rows (all):"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-agent-retail-picker-1366.png
$B fill 'input[placeholder^="Search products"]' "500"
sleep 0.8
echo "retail rows after '500':"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-agent-retail-search-500-1366.png
$B eval "document.querySelector('[role=dialog] [role=radio]')?.click()"
sleep 0.5
$B screenshot /tmp/render/ui/a39-agent-retail-selected-1366.png
$B set viewport 390 844
sleep 1
$B screenshot /tmp/render/ui/a39-agent-retail-picker-mobile-390.png
echo "overflow 390 (sell dialog open):"; $B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
click_text "Cancel"
sleep 0.5
$B set viewport 1366 900

echo "=== staff console (form login) ==="
click_text "Sign out"
sleep 2
$B fill 'input[type="email"]' "adebayo.ogundimu@heedfx.ng"
$B fill 'input[type="password"]' "demo123"
click_text "Sign in"
sleep 3
$B eval "document.querySelector('nextjs-portal')?.remove()"
click_text "Agents"
sleep 2
click_text "Buy stock"
sleep 1.5
echo "staff wholesale rows (all):"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
$B screenshot /tmp/render/ui/a39-staff-wholesale-picker-1366.png
$B fill 'input[placeholder^="Search products"]' "gb"
sleep 0.8
echo "staff wholesale rows after 'gb':"; $B eval "[...document.querySelectorAll('[role=dialog] [role=radio]')].length"
click_text "Cancel"
sleep 0.8

click_text "Vouchers"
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
echo "overflow 1366 (staff dialog open):"; $B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"

echo "=== console errors ==="
$B errors | head -6
$B close
echo "=== done ==="
