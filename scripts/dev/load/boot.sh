#!/bin/bash
# Light boot for load-scenario tool calls: env self-heal + dev server lifecycle.
# The sandbox VM regenerates .env from the 50-byte template (DATABASE_URL only) on
# recycle, and the running server must carry RADIUS_REST_SECRET for the RADIUS REST
# shared-secret check (src/lib/aaa/radius.ts). Restart is forced whenever .env was
# healed or the probe fails; a healthy server from a previous tool call is reused.
set -u
cd /home/z/my-project

if [ ! -f .env ]; then
  echo "[boot] ERROR: .env missing; create it from .env.example and generate independent RADIUS_REST_SECRET/NAS_RADIUS_SECRET values." >&2
  exit 1
fi
REST_SECRET=$(sed -n 's/^RADIUS_REST_SECRET=//p' .env | tail -n 1 | tr -d "\"'[:space:]")
if [[ ! "$REST_SECRET" =~ ^[0-9a-fA-F]{48}$ ]]; then
  echo "[boot] ERROR: RADIUS_REST_SECRET must be a 48-character hex value in .env; no known default is installed." >&2
  exit 1
fi

CODE=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 http://127.0.0.1:3000/api/payments/config 2>/dev/null || true)
UP=0
if [ -n "$CODE" ] && [ "$CODE" != "000" ]; then UP=1; fi

if [ "$UP" = "0" ]; then
  echo "[boot] server down -> starting"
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
