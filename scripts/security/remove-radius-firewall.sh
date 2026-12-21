#!/usr/bin/env bash
# Remove only the myWorldConnect-owned firewall chains and systemd unit.
set -Eeuo pipefail
if [[ $EUID -ne 0 ]]; then echo "Run with sudo." >&2; exit 1; fi
systemctl disable --now mwc-radius-firewall.service 2>/dev/null || true
iptables -w -D INPUT -p udp -m multiport --dports 1812,1813 -j MWC-RADIUS-IN 2>/dev/null || true
iptables -w -D DOCKER-USER -j MWC-RADIUS-DOCKER 2>/dev/null || true
ip6tables -w -D INPUT -p udp -m multiport --dports 1812,1813 -j MWC-RADIUS6-IN 2>/dev/null || true
ip6tables -w -D DOCKER-USER -j MWC-RADIUS6-DOCKER 2>/dev/null || true
iptables -w -F MWC-RADIUS-IN 2>/dev/null || true
iptables -w -X MWC-RADIUS-IN 2>/dev/null || true
iptables -w -F MWC-RADIUS-DOCKER 2>/dev/null || true
iptables -w -X MWC-RADIUS-DOCKER 2>/dev/null || true
ip6tables -w -F MWC-RADIUS6-IN 2>/dev/null || true
ip6tables -w -X MWC-RADIUS6-IN 2>/dev/null || true
ip6tables -w -F MWC-RADIUS6-DOCKER 2>/dev/null || true
ip6tables -w -X MWC-RADIUS6-DOCKER 2>/dev/null || true
rm -f /etc/systemd/system/mwc-radius-firewall.service /usr/local/sbin/mwc-radius-firewall
systemctl daemon-reload
echo "Removed only MWC RADIUS firewall rules and unit."
