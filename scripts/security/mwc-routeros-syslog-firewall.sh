#!/usr/bin/env bash
# Restrict Docker-published RouterOS syslog UDP ingress to exact NAS source IPs.
# Covers both INPUT/userland-proxy and DOCKER-USER/DNAT paths.
set -Eeuo pipefail

BIND_IPV4="${MWC_SYSLOG_BIND_IPV4:-127.0.0.1}"
NAS_IPV4S="${MWC_SYSLOG_NAS_IPV4S:-}"
PORT=5514

for bin in ip iptables ip6tables python3; do
  command -v "$bin" >/dev/null 2>&1 || { echo "Required command not found: $bin" >&2; exit 1; }
done

python3 - "$BIND_IPV4" "$NAS_IPV4S" <<'PY'
import ipaddress, sys
private = tuple(ipaddress.ip_network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
def valid_host(raw):
    address = ipaddress.ip_address(raw.strip())
    return address.version == 4 and any(address in network and address not in (network.network_address, network.broadcast_address) for network in private)
if not valid_host(sys.argv[1]):
    raise SystemExit("MWC_SYSLOG_BIND_IPV4 must be a usable RFC1918 host address")
values = [value.strip() for value in sys.argv[2].split(",") if value.strip()]
if not values:
    raise SystemExit("MWC_SYSLOG_NAS_IPV4S must contain at least one exact RFC1918 NAS address")
for raw in values:
    if not valid_host(raw):
        raise SystemExit(f"NAS allowlist entries must be usable RFC1918 IPv4 host addresses: {raw}")
PY

if ! ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$BIND_IPV4"; then
  echo "Bind address $BIND_IPV4 is not assigned to this host; refusing." >&2
  exit 1
fi
if ! iptables -w -nL DOCKER-USER >/dev/null 2>&1; then
  echo "Docker DOCKER-USER chain is unavailable; start Docker before applying." >&2
  exit 1
fi

IFS=',' read -r -a NAS_ARRAY <<< "$NAS_IPV4S"
iptables -w -N MWC-SYSLOG-IN 2>/dev/null || true
iptables -w -F MWC-SYSLOG-IN
iptables -w -A MWC-SYSLOG-IN -p udp --dport "$PORT" -j DROP
for nas in "${NAS_ARRAY[@]}"; do
  nas="$(echo "$nas" | xargs)"
  iptables -w -I MWC-SYSLOG-IN 1 -s "$nas/32" -d "$BIND_IPV4/32" -p udp --dport "$PORT" -j RETURN
done
iptables -w -C INPUT -d "$BIND_IPV4/32" -p udp --dport "$PORT" -j MWC-SYSLOG-IN 2>/dev/null ||
  iptables -w -I INPUT 1 -d "$BIND_IPV4/32" -p udp --dport "$PORT" -j MWC-SYSLOG-IN

iptables -w -N MWC-SYSLOG-DOCKER 2>/dev/null || true
iptables -w -F MWC-SYSLOG-DOCKER
iptables -w -A MWC-SYSLOG-DOCKER -p udp -m conntrack --ctorigdst "$BIND_IPV4" --ctorigdstport "$PORT" -j DROP
for nas in "${NAS_ARRAY[@]}"; do
  nas="$(echo "$nas" | xargs)"
  iptables -w -I MWC-SYSLOG-DOCKER 1 -s "$nas/32" -p udp -m conntrack --ctorigdst "$BIND_IPV4" --ctorigdstport "$PORT" -j RETURN
done
iptables -w -C DOCKER-USER -j MWC-SYSLOG-DOCKER 2>/dev/null ||
  iptables -w -I DOCKER-USER 1 -j MWC-SYSLOG-DOCKER

ip6tables -w -N MWC-SYSLOG6-IN 2>/dev/null || true
ip6tables -w -F MWC-SYSLOG6-IN
ip6tables -w -A MWC-SYSLOG6-IN -p udp --dport "$PORT" -j DROP
ip6tables -w -C INPUT -p udp --dport "$PORT" -j MWC-SYSLOG6-IN 2>/dev/null ||
  ip6tables -w -I INPUT 1 -p udp --dport "$PORT" -j MWC-SYSLOG6-IN
if ip6tables -w -nL DOCKER-USER >/dev/null 2>&1; then
  ip6tables -w -N MWC-SYSLOG6-DOCKER 2>/dev/null || true
  ip6tables -w -F MWC-SYSLOG6-DOCKER
  ip6tables -w -A MWC-SYSLOG6-DOCKER -p udp -m conntrack --ctorigdstport "$PORT" -j DROP
  ip6tables -w -C DOCKER-USER -j MWC-SYSLOG6-DOCKER 2>/dev/null ||
    ip6tables -w -I DOCKER-USER 1 -j MWC-SYSLOG6-DOCKER
fi

echo "RouterOS syslog ingress policy applied."
echo "Allowed NAS source(s): $NAS_IPV4S"
echo "Destination: $BIND_IPV4 UDP $PORT"
echo "All other IPv4 sources and all IPv6 ingress to this port: DROP"
