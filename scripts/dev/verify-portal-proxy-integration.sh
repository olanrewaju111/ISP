#!/usr/bin/env bash
# Real Nginx -> Next.js integration proof for the portal browser-origin contract.
# Run while the isolated Next.js test server is listening on 127.0.0.1:3000.
# The test uses disposable self-signed TLS and never touches production.
set -Eeuo pipefail

ACTION="${1:-verify}"
CONTAINER="isp-portal-proxy-gate"
WORK="${RUNNER_TEMP:-/tmp}/isp-portal-proxy-gate"
BASE_URL="https://portal.int.heedfx.com:3443"

start_proxy() {
  command -v docker >/dev/null
  command -v openssl >/dev/null
  mkdir -p "$WORK/certs"
  openssl req -x509 -nodes -newkey rsa:2048 -days 1 \
    -keyout "$WORK/certs/key.pem" -out "$WORK/certs/cert.pem" \
    -subj "/CN=portal.int.heedfx.com" \
    -addext "subjectAltName=DNS:portal.int.heedfx.com,IP:127.0.0.1" \
    -addext "basicConstraints=critical,CA:TRUE" >/dev/null 2>&1
  cat > "$WORK/nginx.conf" <<'NGINX'
events {}
http {
  # Preserve HTTP/1.1 WebSocket upgrades for the Next.js development HMR
  # channel. Empty Connection values are omitted for ordinary HTTP requests.
  map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
  }
  server {
    listen 127.0.0.1:3443 ssl;
    server_name portal.int.heedfx.com;
    ssl_certificate /etc/nginx/certs/cert.pem;
    ssl_certificate_key /etc/nginx/certs/key.pem;
    location / {
      proxy_pass http://127.0.0.1:3000;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-Host $http_host;
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
  }
  server {
    listen 127.0.0.1:3444 ssl;
    server_name portal.int.heedfx.com;
    ssl_certificate /etc/nginx/certs/cert.pem;
    ssl_certificate_key /etc/nginx/certs/key.pem;
    location / {
      proxy_pass http://127.0.0.1:3000;
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-Host attacker.example;
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Real-IP $remote_addr;
    }
  }
  server {
    listen 127.0.0.1:3445 ssl;
    server_name portal.int.heedfx.com;
    ssl_certificate /etc/nginx/certs/cert.pem;
    ssl_certificate_key /etc/nginx/certs/key.pem;
    location / {
      proxy_pass http://127.0.0.1:3000;
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-Host $http_host;
      proxy_set_header X-Forwarded-Proto "https,http";
      proxy_set_header X-Real-IP $remote_addr;
    }
  }
  # Isolated fixture port: preserve the synthetic client IPs emitted by the
  # CI journey so unrelated rate-limit buckets remain independent. This port
  # is loopback-only and is never used by production or by the browser smoke.
  server {
    listen 127.0.0.1:3446 ssl;
    server_name 127.0.0.1;
    ssl_certificate /etc/nginx/certs/cert.pem;
    ssl_certificate_key /etc/nginx/certs/key.pem;
    location / {
      proxy_pass http://127.0.0.1:3000;
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-Host $http_host;
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Real-IP $http_x_real_ip;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
  }
}
NGINX
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" --network host \
    -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$WORK/certs:/etc/nginx/certs:ro" nginx:alpine >/dev/null
  for _ in $(seq 1 30); do
    if curl -kfsS --max-time 2 "https://127.0.0.1:3443/api/health" >/dev/null 2>&1; then
      printf 'Reverse proxy ready: %s\n' "$BASE_URL"
      return 0
    fi
    sleep 1
  done
  docker logs "$CONTAINER" >&2 || true
  return 1
}

request_status() {
  local port="$1" origin="$2" fetch_site="$3" forwarded_host="$4" forwarded_proto="$5"
  local -a args=(--silent --show-error --insecure --max-time 10
    --resolve "portal.int.heedfx.com:$port:127.0.0.1"
    -o "$WORK/response-$port.json" -w "%{http_code}"
    -X POST "https://portal.int.heedfx.com:$port/api/portal/auth/login"
    -H "Content-Type: application/json"
    -H "Origin: $origin"
    -H "Sec-Fetch-Site: $fetch_site"
    --data '{"email":"proxy-gate-unknown@example.invalid","password":"not-a-real-password"}')
  # These values are passed as request headers only for the negative metadata
  # probes. The normal port uses the exact trusted Nginx forwarding contract.
  if [[ -n "$forwarded_host" ]]; then args+=(-H "X-Forwarded-Host: $forwarded_host"); fi
  if [[ -n "$forwarded_proto" ]]; then args+=(-H "X-Forwarded-Proto: $forwarded_proto"); fi
  curl "${args[@]}"
}

verify_proxy() {
  local same cross mismatch bad_proto
  same="$(request_status 3443 "$BASE_URL" same-origin "" "")"
  cross="$(request_status 3443 "https://attacker.example" cross-site "" "")"
  mismatch="$(request_status 3444 "$BASE_URL" same-origin "" "")"
  bad_proto="$(request_status 3445 "$BASE_URL" same-origin "" "")"

  test "$same" = "401" || { echo "Same-origin request should reach credential validation (401), got $same"; cat "$WORK/response-3443.json"; return 1; }
  test "$cross" = "403" || { echo "Cross-origin request should be rejected (403), got $cross"; cat "$WORK/response-3443.json"; return 1; }
  test "$mismatch" = "403" || { echo "Host/forwarded-host mismatch should be rejected (403), got $mismatch"; cat "$WORK/response-3444.json"; return 1; }
  test "$bad_proto" = "403" || { echo "List-valued forwarded protocol should be rejected (403), got $bad_proto"; cat "$WORK/response-3445.json"; return 1; }

  python3 - "${NEXT_LOG:-/tmp/isp-hotspot-recovery-next.log}" <<'PY'
import json
import re
import sys

log_path = sys.argv[1]
events = []
with open(log_path, encoding="utf-8", errors="replace") as stream:
    for line in stream:
        if "browser_mutation_origin.rejected" not in line:
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        if record.get("event") == "browser_mutation_origin.rejected":
            events.append(record)

assert events, "structured browser_mutation_origin.rejected event was not captured"
assert any(
    isinstance(event.get("requestId"), str)
    and re.fullmatch(r"[0-9a-fA-F-]{36}", event["requestId"])
    and event.get("method") == "POST"
    and isinstance(event.get("reason"), str)
    and event["reason"]
    for event in events
), "origin rejection event is missing a correlatable requestId, method or reason"

with open(log_path, encoding="utf-8", errors="replace") as stream:
    logs = stream.read()
assert "not-a-real-password" not in logs, "test password leaked to logs"
assert "proxy-gate-unknown@example.invalid" not in logs, "test email leaked to logs"
print(f"PASS: {len(events)} structured origin rejections are traceable and contain no test credentials")
PY
  echo "PASS: same-origin=$same; cross-origin=$cross; host-mismatch=$mismatch; invalid-proto=$bad_proto"
}

case "$ACTION" in
  start) start_proxy ;;
  verify) verify_proxy ;;
  stop) docker rm -f "$CONTAINER" >/dev/null 2>&1 || true ;;
  *) echo "Usage: $0 {start|verify|stop}" >&2; exit 2 ;;
esac
