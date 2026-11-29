#!/bin/bash
# a43 — advertising on the public surfaces (RUNBOOK §43): the /hotspot
# CaptiveAdBanner and the /portal AdSlot must render a live creative
# ("Sponsored" badge + title), with zero document overflow.
set -u
cd /home/z/my-project
mkdir -p /tmp/render/ui
B="agent-browser"
$B close 2>/dev/null || true

# ---------- /hotspot: CaptiveAdBanner ----------
$B open http://localhost:3000/hotspot
$B wait --text "Heedfx WiFi"
sleep 2
$B eval "document.querySelector('nextjs-portal')?.remove()"
sleep 0.5
echo "sponsored badge count:"
$B eval "[...document.querySelectorAll('span')].filter(s => s.textContent.trim() === 'Sponsored').length"
echo "banner title found:"
$B eval "!!([...document.querySelectorAll('p')].find(p => p.textContent.includes('December Gadget Fair') || p.textContent.includes('Captive banner Nov')))"
echo "learn-more link count:"
$B eval "document.querySelectorAll('a[rel~=\"sponsored\"]').length"
echo "overflow 1366:"
$B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
$B screenshot /tmp/render/ui/a43-hotspot-banner-1366.png

# ---------- /portal: AdSlot (consent pre-set true by the §43 fixture) ----------
$B open http://localhost:3000/portal
$B wait --text "Sign in"
sleep 1
$B eval "document.querySelector('nextjs-portal')?.remove()"
$B eval "(() => { const el=document.querySelector('#portal-email'); const s=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; s.call(el,'ads-verify@heedfx.ng'); el.dispatchEvent(new Event('input',{bubbles:true})); return 'email-set'; })()"
$B eval "(() => { const pw=document.querySelector('#portal-password'); const st=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; st.call(pw,'demo123'); pw.dispatchEvent(new Event('input',{bubbles:true})); return 'pw-set'; })()"
$B eval "[...document.querySelectorAll('button')].find(b => b.textContent.includes('Sign in'))?.click()"
$B wait --text "Wallet balance"
sleep 2
$B eval "document.querySelector('nextjs-portal')?.remove()"
echo "portal sponsored badge count:"
$B eval "[...document.querySelectorAll('span')].filter(s => s.textContent.trim() === 'Sponsored').length"
echo "portal ad title found:"
$B eval "!!([...document.querySelectorAll('p')].find(p => p.textContent.includes('TechWave Gadget Fair')))"
echo "portal overflow 1366:"
$B eval "document.documentElement.scrollWidth - document.documentElement.clientWidth"
$B screenshot /tmp/render/ui/a43-portal-adslot-1366.png
$B close 2>/dev/null || true
