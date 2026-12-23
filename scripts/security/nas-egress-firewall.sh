#!/usr/bin/env bash
# Restrict only the app container's routed IPv4 access to private networks.
# Default is dry-run. Apply only after reviewing the resolved app IPs and NAS allowlist.
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-infra/production/docker-compose.yml}"
MODE="${1:---dry-run}"
CHAIN="MWC-NAS-EGRESS"
ALLOWLIST="${HFX_NAS_EGRESS_ALLOWLIST:-}"

fail() { echo "ERROR: $*" >&2; exit 1; }
[[ "$MODE" == "--dry-run" || "$MODE" == "--apply" || "$MODE" == "--remove" ]] || fail "usage: $0 [--dry-run|--apply|--remove]"
command -v docker >/dev/null || fail "docker is required"
command -v iptables >/dev/null || fail "iptables is required"
command -v python3 >/dev/null || fail "python3 is required"

if [[ "$MODE" == "--remove" ]]; then
  iptables -w -S DOCKER-USER >/dev/null 2>&1 || fail "DOCKER-USER chain is unavailable; no firewall changes made"
  while IFS= read -r rule; do
    [[ "$rule" == *"-j $CHAIN"* ]] || continue
    read -r -a fields <<<"${rule#-A DOCKER-USER }"
    iptables -w -D DOCKER-USER "${fields[@]}"
  done < <(iptables -w -S DOCKER-USER)
  if iptables -w -S "$CHAIN" >/dev/null 2>&1; then
    iptables -w -F "$CHAIN"
    iptables -w -X "$CHAIN"
  fi
  echo "Removed all $CHAIN jumps and the owned chain."
  exit 0
fi

mapfile -t APP_CONTAINERS < <(docker compose -f "$COMPOSE_FILE" ps -q app)
[[ "${#APP_CONTAINERS[@]}" -eq 1 ]] || fail "expected exactly one app container; found ${#APP_CONTAINERS[@]} (refusing partial policy coverage)"
APP_ID="${APP_CONTAINERS[0]}"
APP_HEALTH="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}' "$APP_ID")"
[[ "$APP_HEALTH" == "healthy" ]] || fail "app container is not healthy ($APP_HEALTH); refusing to change firewall state"
INSPECT="$(docker inspect "$APP_ID")"
APP_IPS="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; print(" ".join(n.get("IPAddress","") for n in d["NetworkSettings"]["Networks"].values() if n.get("IPAddress")))' <<<"$INSPECT")"
APP_IPV6="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; print(" ".join(n.get("GlobalIPv6Address","") for n in d["NetworkSettings"]["Networks"].values() if n.get("GlobalIPv6Address")))' <<<"$INSPECT")"
[[ -n "$APP_IPS" ]] || fail "app container has no IPv4 address"
[[ -z "$APP_IPV6" ]] || fail "app container has IPv6 addresses ($APP_IPV6); configure and verify equivalent ip6tables egress restrictions before applying"

# Preserve required app-to-DB/cache traffic. These are resolved from the same
# Compose project, not accepted as operator-supplied arbitrary destinations.
DEPENDENCY_TARGETS=()
for service in postgres redis; do
  dep_id="$(docker compose -f "$COMPOSE_FILE" ps -q "$service" | head -n1)"
  [[ -n "$dep_id" ]] || fail "required Compose dependency '$service' is not running; refusing to apply a policy that could break the app"
  dep_health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing-healthcheck{{end}}' "$dep_id")"
  [[ "$dep_health" == "healthy" ]] || fail "required Compose dependency '$service' is not healthy ($dep_health)"
  dep_inspect="$(docker inspect "$dep_id")"
  dep_ip="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; ips=[n.get("IPAddress","") for n in d["NetworkSettings"]["Networks"].values() if n.get("IPAddress")]; print(" ".join(ips))' <<<"$dep_inspect")"
  dep_ipv6="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; ips=[n.get("GlobalIPv6Address","") for n in d["NetworkSettings"]["Networks"].values() if n.get("GlobalIPv6Address")]; print(" ".join(ips))' <<<"$dep_inspect")"
  [[ -n "$dep_ip" && -z "$dep_ipv6" ]] || fail "dependency '$service' has no IPv4 or has IPv6; review dual-stack firewall policy first"
  read -r -a dep_ips <<<"$dep_ip"
  dep_port=5432
  [[ "$service" != "redis" ]] || dep_port=6379
  for ip in "${dep_ips[@]}"; do
    DEPENDENCY_TARGETS+=("$ip:$dep_port/tcp")
  done
done

if [[ "$MODE" != "--remove" ]]; then
  [[ -n "$ALLOWLIST" ]] || fail "set HFX_NAS_EGRESS_ALLOWLIST=IPv4:port/tcp[,IPv4:port/udp...] to the exact NAS management endpoints"
fi

declare -a APP_SOURCES=()
read -r -a APP_SOURCES <<<"$APP_IPS"
declare -a TARGETS=()
if [[ "$MODE" != "--remove" ]]; then
  IFS=',' read -r -a RAW_TARGETS <<<"$ALLOWLIST"
  for target in "${RAW_TARGETS[@]}"; do
    python3 - "$target" <<'PY' || exit 1
import ipaddress, sys
value = sys.argv[1]
try:
    endpoint, proto = value.rsplit("/", 1)
    host, port = endpoint.rsplit(":", 1)
    address = ipaddress.IPv4Address(host)
    rfc1918 = any(address in ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
    if not rfc1918: raise ValueError("NAS endpoint must be an RFC1918 private address")
    p = int(port)
    if not 1 <= p <= 65535 or proto not in ("tcp", "udp"): raise ValueError()
except Exception:
    print(f"Invalid NAS allowlist entry {value!r}; expected IPv4:port/tcp or IPv4:port/udp", file=sys.stderr)
    sys.exit(1)
PY
    TARGETS+=("$target")
  done
fi

echo "Compose: $COMPOSE_FILE"
echo "App container: $APP_ID"
echo "App IPv4 source(s): ${APP_SOURCES[*]}"
echo "NAS management endpoint allowlist: ${TARGETS[*]:-(none)}"
echo "Required Compose dependencies: ${DEPENDENCY_TARGETS[*]}"
echo "Mode: $MODE"

if [[ "$MODE" == "--dry-run" ]]; then
  echo "Would allow required Compose DB/cache endpoints plus listed NAS management endpoints, then drop other private/link-local/CGNAT IPv4 egress from the app container."
  echo "No firewall state changed."
  exit 0
fi

iptables -w -S DOCKER-USER >/dev/null 2>&1 || fail "DOCKER-USER chain is unavailable; refusing to alter host firewall state"

if ! iptables -w -S "$CHAIN" >/dev/null 2>&1; then
  iptables -w -N "$CHAIN"
fi
iptables -w -F "$CHAIN"

# Do not exempt ESTABLISHED,RELATED traffic here. An old conntrack entry
# must not keep access to a destination that this policy now blocks. Exact
# DB/cache and NAS endpoints are allowed below regardless of connection state;
# public destinations fall through to the final RETURN.
# Permit only exact NAS management endpoints. RETURN hands the packet back to
# Docker's normal forwarding path; it does not bypass the host's other rules.
for target in "${DEPENDENCY_TARGETS[@]}" "${TARGETS[@]}"; do
  endpoint="${target%/*}"
  protocol="${target##*/}"
  host="${endpoint%:*}"
  port="${endpoint##*:}"
  iptables -w -A "$CHAIN" -d "$host/32" -p "$protocol" --dport "$port" -j RETURN
done

# Block app-container access to all other special/private IPv4 destinations.
for cidr in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4; do
  iptables -w -A "$CHAIN" -d "$cidr" -j DROP
done
iptables -w -A "$CHAIN" -j RETURN

# Remove stale source-IP jumps from a previous app container before
# attaching the current container addresses to this dedicated chain.
while IFS= read -r rule; do
  [[ "$rule" == *"-j $CHAIN"* ]] || continue
  read -r -a fields <<<"${rule#-A DOCKER-USER }"
  iptables -w -D DOCKER-USER "${fields[@]}"
done < <(iptables -w -S DOCKER-USER)

for source in "${APP_SOURCES[@]}"; do
  iptables -w -C DOCKER-USER -s "$source/32" -j "$CHAIN" 2>/dev/null ||
    iptables -w -I DOCKER-USER 1 -s "$source/32" -j "$CHAIN"
done
echo "Applied $CHAIN for app IPv4 source(s). Re-run after container recreation; use --remove to roll back."
