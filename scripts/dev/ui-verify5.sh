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
$B find text "Emeka Duru" click
sleep 4
$B eval "document.querySelector('nextjs-portal')?.remove()"
sleep 1
$B screenshot /tmp/render/ui/50-agent-portal.png
echo "--- buy stock dialog ---"
$B find text "Buy wholesale stock" click
sleep 1.5
$B screenshot /tmp/render/ui/51-agent-buy.png
echo "--- errors ---"
$B errors | head -6
$B close
