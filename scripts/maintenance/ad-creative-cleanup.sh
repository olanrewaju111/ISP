#!/bin/sh
set -u

: "${HOTSPOT_ENFORCEMENT_CRON_SECRET:?HOTSPOT_ENFORCEMENT_CRON_SECRET is required}"

while true; do
  if curl --silent --show-error --fail --max-time 120 \
    -X POST \
    -H "Authorization: Bearer ${HOTSPOT_ENFORCEMENT_CRON_SECRET}" \
    "http://app:3000/api/cron/ad-creative-cleanup"; then
    sleep 86400
  else
    rc=$?
    echo "AD_CREATIVE_CLEANUP_FAILED curl_exit=$rc"
    sleep 900
  fi
done
