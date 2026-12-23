#!/usr/bin/env bash
# Restrict Docker-published FreeRADIUS UDP ingress to approved private NAS IPs.
# Uses INPUT for userland-proxy traffic and DOCKER-USER for DNAT/forwarded traffic.
set -Eeuo pipefail

BIND_IPV4="${MWC_RADIUS_BIND_IPV4:-10.22.32.10}"
NAS_IPV4S="${MWC_RADIUS_NAS_IPV4S:-10.22.32.1}"
PORTS="1812,1813"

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
    raise SystemExit("MWC_RADIUS_BIND_IPV4 must be a usable RFC1918 host address")
nas_values = [value.strip() for value in sys.argv[2].split(",") if value.strip()]
if not nas_values:
    raise SystemExit("NAS allowlist must contain at least one RFC1918 IPv4 host address")
for raw in nas_values:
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

# Validate allowlist as individual exact host addresses; never accept CIDRs.
IFS=',' read -r -a NAS_ARRAY <<< "$NAS_IPV4S"
if (("${#NAS_ARRAY[@]}" == 0)); then echo "NAS allowlist is empty." >&2; exit 1; fi

# Rebuild only our own chains. Existing unrelated firewall rules are untouched.
iptables -w -N MWC-RADIUS-IN 2>/dev/null || true
iptables -w -F MWC-RADIUS-IN
# Install the deny rule first; allowed sources are inserted ahead of it.
iptables -w -A MWC-RADIUS-IN -p udp -m multiport --dports "$PORTS" -j DROP
for nas in "${NAS_ARRAY[@]}"; do
  nas="$(echo "$nas" | xargs)"
  iptables -w -I MWC-RADIUS-IN 1 -s "$nas/32" -d "$BIND_IPV4/32" -p udp -m multiport --dports "$PORTS" -j RETURN
done
iptables -w -C INPUT -d "$BIND_IPV4/32" -p udp -m multiport --dports "$PORTS" -j MWC-RADIUS-IN 2>/dev/null ||
  iptables -w -I INPUT 1 -d "$BIND_IPV4/32" -p udp -m multiport --dports "$PORTS" -j MWC-RADIUS-IN

iptables -w -N MWC-RADIUS-DOCKER 2>/dev/null || true
iptables -w -F MWC-RADIUS-DOCKER
# Deny first, then insert exact source exceptions ahead of the deny rules.
for port in 1812 1813; do
  iptables -w -A MWC-RADIUS-DOCKER -p udp \
    -m conntrack --ctorigdst "$BIND_IPV4" --ctorigdstport "$port" -j DROP
done
for nas in "${NAS_ARRAY[@]}"; do
  nas="$(echo "$nas" | xargs)"
  for port in 1812 1813; do
    iptables -w -I MWC-RADIUS-DOCKER 1 -s "$nas/32" -p udp \
      -m conntrack --ctorigdst "$BIND_IPV4" --ctorigdstport "$port" -j RETURN
  done
done
iptables -w -C DOCKER-USER -j MWC-RADIUS-DOCKER 2>/dev/null ||
  iptables -w -I DOCKER-USER 1 -j MWC-RADIUS-DOCKER

# Compose will bind IPv4 only. Also explicitly deny IPv6 RADIUS ingress so a
# later wildcard/dual-stack publication cannot silently expose the service.
ip6tables -w -N MWC-RADIUS6-IN 2>/dev/null || true
ip6tables -w -F MWC-RADIUS6-IN
ip6tables -w -A MWC-RADIUS6-IN -p udp -m multiport --dports "$PORTS" -j DROP
ip6tables -w -C INPUT -p udp -m multiport --dports "$PORTS" -j MWC-RADIUS6-IN 2>/dev/null ||
  ip6tables -w -I INPUT 1 -p udp -m multiport --dports "$PORTS" -j MWC-RADIUS6-IN

# If Docker has an IPv6 forwarding chain, guard that path as well.
if ip6tables -w -nL DOCKER-USER >/dev/null 2>&1; then
  ip6tables -w -N MWC-RADIUS6-DOCKER 2>/dev/null || true
  ip6tables -w -F MWC-RADIUS6-DOCKER
  for port in 1812 1813; do
    ip6tables -w -A MWC-RADIUS6-DOCKER -p udp -m conntrack --ctorigdstport "$port" -j DROP
  done
  ip6tables -w -C DOCKER-USER -j MWC-RADIUS6-DOCKER 2>/dev/null ||
    ip6tables -w -I DOCKER-USER 1 -j MWC-RADIUS6-DOCKER
fi

echo "myWorldConnect RADIUS ingress policy applied."
echo "Allowed NAS source(s): $NAS_IPV4S"
echo "Destination: $BIND_IPV4 UDP 1812,1813"
echo "All other IPv4 sources/destinations and all IPv6 ingress: DROP"
