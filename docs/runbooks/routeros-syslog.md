# RouterOS remote syslog collection

This optional stack collects MikroTik RouterOS remote syslog into local Loki using Vector. It is disabled by default and does not alter RADIUS, CoA, or subscriber forwarding.

## Network boundaries
- Vector receives UDP/5514 only on the explicitly selected private server interface.
- Loki HTTP query access binds to host loopback (127.0.0.1:3100). Do not publish it on a LAN/public interface or expose it through the reverse proxy.
- RouterOS syslog uses unauthenticated, unencrypted UDP. Use a trusted management network and exact-source host firewall allowlisting.
- Loki labels use only the static `source=routeros` value. Router identity, source IP, severity and facility remain JSON fields, not labels, to avoid high-cardinality label injection.
- Messages are untrusted and may contain subscriber identifiers, device addresses, or other operational data. Restrict access and retention.

## Configure and start
Set the real private server address in the deployment .env. Loki is hard-bound to host loopback (`127.0.0.1:3100`) in Compose and has no override variable:

    MWC_SYSLOG_BIND_IP=10.22.32.10

Replace the example address with the actual interface address. Start the optional profile:

    docker compose -f infra/production/docker-compose.yml --profile routeros-logging up -d loki routeros-syslog

Before configuring routers, install the exact-source firewall policy. Supply the host's private IPv4 address and comma-separated registered NAS source addresses:

    sudo env MWC_SYSLOG_BIND_IPV4=10.22.32.10 MWC_SYSLOG_NAS_IPV4S=10.22.32.20,10.22.32.21 bash scripts/security/install-routeros-syslog-firewall.sh

The installer validates RFC1918 host addresses, confirms the bind address is assigned locally, checks Docker's DOCKER-USER chain, and requires the operator to type APPLY-SYSLOG-FIREWALL. It installs a systemd oneshot service that reapplies policy after Docker starts or restarts. Review the generated unit and iptables/ip6tables rules. Do not apply until the NAS source list and server interface are verified.

## Configure RouterOS
Check existing /system logging rules first to avoid duplicates. Apply one router at a time after the receiver and firewall are ready:

    /system logging action add name=mwc-remote target=remote remote=10.22.32.10 remote-port=5514 bsd-syslog=yes
    /system logging add topics=critical action=mwc-remote
    /system logging add topics=error action=mwc-remote
    /system logging add topics=warning action=mwc-remote
    /system logging add topics=radius action=mwc-remote
    /system logging add topics=hotspot action=mwc-remote
    /system logging add topics=ppp action=mwc-remote
    /system logging add topics=account action=mwc-remote
    /system logging add topics=interface action=mwc-remote

Do not enable the broad info topic on a busy router without measuring volume and retention.

## Verify collection
Query recent events locally on the Docker host. Replace the source IP with an exact NAS address:

    curl -G --silent http://127.0.0.1:3100/loki/api/v1/query_range --data-urlencode 'query={source="routeros"} | json | nas_source_ip="10.22.32.20"' --data-urlencode 'limit=100' --data-urlencode 'direction=BACKWARD' --data-urlencode "start=$(date -u -d '1 hour ago' +%s%N)" --data-urlencode "end=$(date -u +%s%N)"

Confirm the JSON fields nas_source_ip, router_identity, severity_name, facility_name, and event timestamp. A received syslog event proves only that a UDP message reached the collector. It does not prove RADIUS accounting delivery, CoA/Disconnect ACK, or subscriber session termination. Correlate those separately with application RADIUS events, FreeRADIUS output, and enforcement records.

## Operational cautions
- Keep Loki host binding at loopback and Vector UDP ingress at the private management interface.
- Keep firewall allowlisting limited to registered NAS IP addresses. UDP source addresses can be spoofed on an untrusted network.
- Monitor Loki and Vector disk usage; Loki retention is configured for 30 days. Protect persistent volumes.
- Test host reboot and Docker restart to verify the systemd firewall service reapplies rules.
- Never treat syslog absence as proof that a NAS is offline; use independent RADIUS and management-plane health signals.
