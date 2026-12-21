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
echo "This will allow only these private NAS address(es): $NAS_IPV4S"
echo "to reach $BIND_IPV4 UDP ports 1812 and 1813."
echo "Other IPv4 sources and all IPv6 sources will be blocked on those ports."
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
systemctl --no-pager --full status mwc-radius-firewall.service
