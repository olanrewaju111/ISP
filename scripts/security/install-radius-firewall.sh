#!/usr/bin/env bash
# Install persistent RADIUS ingress rules. Does not restart Docker or FreeRADIUS.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SOURCE="$ROOT/scripts/security/mwc-radius-firewall.sh"
DEST="/usr/local/sbin/mwc-radius-firewall"
UNIT="/etc/systemd/system/mwc-radius-firewall.service"

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo bash scripts/security/install-radius-firewall.sh" >&2
  exit 1
fi
[[ -f "$SOURCE" ]] || { echo "Missing $SOURCE" >&2; exit 1; }

BIND_IPV4="${MWC_RADIUS_BIND_IPV4:-10.22.32.10}"
NAS_IPV4S="${MWC_RADIUS_NAS_IPV4S:-10.22.32.1}"
for bin in ip iptables ip6tables python3 systemctl; do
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
ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$BIND_IPV4" || {
  echo "Server LAN address $BIND_IPV4 is not assigned here; refusing." >&2; exit 1;
}
iptables -w -nL DOCKER-USER >/dev/null 2>&1 || {
  echo "Docker DOCKER-USER chain is unavailable; start Docker first." >&2; exit 1;
}

echo "This will pass only these private NAS address(es) through the MWC policy: $NAS_IPV4S"
echo "to reach $BIND_IPV4 UDP ports 1812 and 1813."
echo "Other IPv4 sources and all IPv6 sources will be blocked on those ports; existing INPUT/DOCKER-USER rules still apply to allowed packets."
echo "No UFW changes, Docker restart, container restart, or unrelated port changes."
read -r -p "Type APPLY-RADIUS-FIREWALL to continue: " answer
[[ "$answer" == "APPLY-RADIUS-FIREWALL" ]] || { echo "Cancelled."; exit 1; }

install -m 0755 "$SOURCE" "$DEST"
cat > "$UNIT" <<EOF
[Unit]
Description=myWorldConnect FreeRADIUS LAN ingress allowlist
Wants=network-online.target
After=network-online.target docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
Environment="MWC_RADIUS_BIND_IPV4=$BIND_IPV4"
Environment="MWC_RADIUS_NAS_IPV4S=$NAS_IPV4S"
ExecStart=$DEST
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now mwc-radius-firewall.service
systemctl restart mwc-radius-firewall.service
systemctl --no-pager --full status mwc-radius-firewall.service
