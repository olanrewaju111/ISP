#!/usr/bin/env bash
# Install persistent RouterOS syslog ingress rules. Does not restart Docker.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SOURCE="$ROOT/scripts/security/mwc-routeros-syslog-firewall.sh"
DEST="/usr/local/sbin/mwc-routeros-syslog-firewall"
UNIT="/etc/systemd/system/mwc-routeros-syslog-firewall.service"

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo bash scripts/security/install-routeros-syslog-firewall.sh" >&2
  exit 1
fi
[[ -f "$SOURCE" ]] || { echo "Missing $SOURCE" >&2; exit 1; }
BIND_IPV4="${MWC_SYSLOG_BIND_IPV4:-}"
NAS_IPV4S="${MWC_SYSLOG_NAS_IPV4S:-}"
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
    raise SystemExit("MWC_SYSLOG_BIND_IPV4 must be a usable RFC1918 host address")
values = [value.strip() for value in sys.argv[2].split(",") if value.strip()]
if not values:
    raise SystemExit("MWC_SYSLOG_NAS_IPV4S must contain exact RFC1918 NAS addresses")
for raw in values:
    if not valid_host(raw):
        raise SystemExit(f"Invalid NAS source address: {raw}")
PY
ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$BIND_IPV4" || {
  echo "Server LAN address $BIND_IPV4 is not assigned here; refusing." >&2; exit 1;
}
iptables -w -nL DOCKER-USER >/dev/null 2>&1 || {
  echo "Docker DOCKER-USER chain is unavailable; start Docker first." >&2; exit 1;
}

echo "This will allow only NAS source(s) $NAS_IPV4S to reach $BIND_IPV4 UDP 5514."
echo "All other IPv4 sources and all IPv6 sources will be blocked on that port."
read -r -p "Type APPLY-SYSLOG-FIREWALL to continue: " answer
[[ "$answer" == "APPLY-SYSLOG-FIREWALL" ]] || { echo "Cancelled."; exit 1; }

install -m 0755 "$SOURCE" "$DEST"
cat > "$UNIT" <<EOF
[Unit]
Description=myWorldConnect RouterOS syslog LAN ingress allowlist
Wants=network-online.target
After=network-online.target docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
Environment="MWC_SYSLOG_BIND_IPV4=$BIND_IPV4"
Environment="MWC_SYSLOG_NAS_IPV4S=$NAS_IPV4S"
ExecStart=$DEST
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now mwc-routeros-syslog-firewall.service
systemctl restart mwc-routeros-syslog-firewall.service
systemctl --no-pager --full status mwc-routeros-syslog-firewall.service
