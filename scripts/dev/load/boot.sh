#!/bin/bash
# Light boot for load-scenario tool calls: env self-heal + dev server lifecycle.
# The sandbox VM regenerates .env from the 50-byte template (DATABASE_URL only) on
# recycle, and the running server must carry RADIUS_REST_SECRET for the RADIUS REST
# shared-secret check (src/lib/aaa/radius.ts). Restart is forced whenever .env was
# healed or the probe fails; a healthy server from a previous tool call is reused.
set -u
cd /home/z/my-project

HEALED=0
if ! grep -q "^RADIUS_REST_SECRET=" .env 2>/dev/null; then
  printf '\n# FreeRADIUS <-> platform REST shared secret (lab value; rotate before production - see Runbook)\nRADIUS_REST_SECRET=hfx-lab-radius-5be3060cc4ca826354453bcb28f00f88\n' >> .env
  HEALED=1
  echo "[boot] .env healed (RADIUS_REST_SECRET appended)"
fi

CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3000/api/payments/config 2>/dev/null || true)
UP=0
if [ -n "$CODE" ] && [ "$CODE" != "000" ]; then UP=1; fi

if [ "$HEALED" = "1" ] || [ "$UP" = "0" ]; then
  if [ "$UP" = "1" ]; then
    echo "[boot] server running but .env was healed -> restarting so it picks up the secret"
    pkill -f "next dev -p 3000" 2>/dev/null; pkill -f "bun run dev" 2>/dev/null; sleep 2
  else
    echo "[boot] server down -> starting"
  fi
  setsid bash -c 'exec bun run dev > dev.log 2>&1 < /dev/null' & disown
  for i in $(seq 1 60); do
    sleep 1
    CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3000/api/payments/config 2>/dev/null || true)
    if [ -n "$CODE" ] && [ "$CODE" != "000" ]; then echo "[boot] server up after ${i}s (HTTP $CODE)"; UP=1; break; fi
  done
fi

if [ "$UP" != "1" ]; then
  echo "[boot] SERVER FAILED TO START"; tail -20 dev.log 2>/dev/null; exit 1
fi
echo "[boot] ready (probe HTTP $CODE)"
