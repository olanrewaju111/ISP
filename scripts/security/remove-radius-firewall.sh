#!/usr/bin/env bash
# Remove only the myWorldConnect-owned firewall chains and systemd unit.
set -Eeuo pipefail
if [[ $EUID -ne 0 ]]; then echo "Run with sudo." >&2; exit 1; fi
systemctl disable --now mwc-radius-firewall.service 2>/dev/null || true
# Remove the exact owned jumps regardless of the bind IP configured at install time.
for spec in "iptables INPUT MWC-RADIUS-IN" "iptables DOCKER-USER MWC-RADIUS-DOCKER" "ip6tables INPUT MWC-RADIUS6-IN" "ip6tables DOCKER-USER MWC-RADIUS6-DOCKER"; do
  read -r bin parent chain <<<"$spec"
  command -v "$bin" >/dev/null 2>&1 || continue
  "$bin" -w -S "$parent" 2>/dev/null | while IFS= read -r rule; do
    [[ "$rule" == *"-j $chain"* ]] || continue
    read -r -a fields <<<"${rule#-A $parent }"
    "$bin" -w -D "$parent" "${fields[@]}" 2>/dev/null || true
  done
done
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
