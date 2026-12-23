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

APP_ID="$(docker compose -f "$COMPOSE_FILE" ps -q app | head -n1)"
[[ -n "$APP_ID" ]] || fail "app container not found; start the selected Compose project first"
INSPECT="$(docker inspect "$APP_ID")"
APP_IPS="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; print(" ".join(n.get("IPAddress","") for n in d["NetworkSettings"]["Networks"].values() if n.get("IPAddress")))' <<<"$INSPECT")"
APP_IPV6="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read())[0]; print(" ".join(n.get("GlobalIPv6Address","") for n in d["NetworkSettings"]["Networks"].values() if n.get("GlobalIPv6Address")))' <<<"$INSPECT")"
[[ -n "$APP_IPS" ]] || fail "app container has no IPv4 address"
[[ -z "$APP_IPV6" ]] || fail "app container has IPv6 addresses ($APP_IPV6); configure and verify equivalent ip6tables egress restrictions before applying"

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
    ipaddress.IPv4Address(host)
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
echo "NAS endpoint allowlist: ${TARGETS[*]:-(none)}"
echo "Mode: $MODE"

if [[ "$MODE" == "--dry-run" ]]; then
  echo "Would create $CHAIN, allow only the listed NAS destination IP:port pairs, then drop other private/link-local/CGNAT IPv4 egress from the app container."
  echo "No firewall state changed."
  exit 0
fi

iptables -w -S DOCKER-USER >/dev/null 2>&1 || fail "DOCKER-USER chain is unavailable; refusing to alter host firewall state"

if ! iptables -w -S "$CHAIN" >/dev/null 2>&1; then
  iptables -w -N "$CHAIN"
fi
iptables -w -F "$CHAIN"

# Preserve already-established flows during a controlled rollout; new private
# connections still need an explicit NAS endpoint allow rule below.
iptables -w -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN

# Permit only exact NAS management endpoints. RETURN hands the packet back to
# Docker's normal forwarding path; it does not bypass the host's other rules.
for target in "${TARGETS[@]}"; do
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
