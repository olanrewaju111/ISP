# myWorldConnect NAS-managed HotSpot configuration

The NAS database record managed in Admin → Network is the application source of truth for NAS code, RADIUS source IP, client-facing HotSpot address, vendor, site and operational status. RouterOS itself remains a separately configured appliance; changing its live settings is not automatic. Keep the RouterOS system identity (the NAS-Identifier sent to RADIUS in this deployment) exactly equal to the immutable NAS code in Admin. If the appliance identity differs, implement an explicit mapping rather than assuming the FreeRADIUS client shortname is the NAS-Identifier.

## Render the RouterOS login page

After creating/updating a MikroTik NAS in Admin and confirming it is ONLINE with a client-facing hotspotAddress, render the template from the same database record:

```sh
bun scripts/dev/render-mikrotik-hotspot-template.ts \
  --code BASE-MWC-CORE-RB5009 \
  --portal-origin https://hotspot.int.heedfx.com \
  --output /tmp/myworldconnect-login.html
```

Use the intended portal origin for the deployment. HTTP is supported only for the current HTTP-only staging arrangement; it does not provide confidentiality or integrity. Move to HTTPS before public production exposure. The generated file contains the DB-managed NAS code and no hardcoded deployment-specific NAS identifier. Upload it to the RouterOS HotSpot html-directory after reviewing the output. Re-render and reinstall it whenever the NAS code or portal origin changes.

The generator is read-only against the database. It refuses missing, offline, non-MikroTik or incomplete NAS records, and it never writes RouterOS configuration itself.

For CoovaChilli hand-back, the browser-supplied `uamip` and `uamport` must exactly match the selected NAS row's registered private `hotspotAddress` endpoint. If the registered address has no explicit port, the expected UAM port is `3990`; if it includes a port, that exact port is required. Private-network membership alone is not trusted; arbitrary LAN addresses, public targets and port mismatches are rejected because the legacy `/logon` protocol carries voucher credentials in its query string.

## FreeRADIUS client trust boundary

Production `clients.conf` includes a runtime-generated `clients.generated.conf`. The `radius-client-render` Compose service reads ONLINE NASDevice rows from PostgreSQL, decrypts each NAS's field-bound AES-256-GCM `coaSecret`, validates the registered IPv4 source and secret shape, and writes the allowlist atomically with mode 0600. FreeRADIUS refuses to start if the generated file is missing, empty, contains no clients, or has unresolved placeholders. The generated file is gitignored and must never be copied into source control or support bundles. The broad lab clients remain isolated in `clients.lab.conf` and are mounted only by the lab Compose stack.

Only physical production NAS devices should be marked ONLINE in the production database; keep bench, loopback and lab NAS rows OFFLINE. The renderer requires RFC1918 private IPv4 source addresses and rejects loopback, link-local, multicast, unspecified, public and reserved addresses rather than silently excluding them. Every ONLINE NAS must have its own encrypted 64-hex RADIUS/CoA shared secret in Admin → Network. For MikroTik, that per-device value must match that router's `/radius` and incoming CoA configuration. Secrets must be unique across NAS devices; duplicate secrets, duplicate source addresses, missing credentials or bench/simulator rows tagged `capabilitiesJson.benchSim=true` fail the render and prevent FreeRADIUS from starting with a partial allowlist. Offline/maintenance NAS rows are not rendered.

NAS changes are not hot-reloaded while FreeRADIUS is running. After adding, changing, enabling or disabling a NAS in Admin, use the guarded reconciliation script:

```sh
# Default: infra/production/docker-compose.yml
bash scripts/maintenance/reconcile-freeradius-clients.sh

# If operating the root unified Compose stack instead:
MWC_COMPOSE_FILE=docker-compose.yml \
  bash scripts/maintenance/reconcile-freeradius-clients.sh
```

The script requires an already-running FreeRADIUS service, snapshots the currently active generated allowlist, renders all ONLINE NAS records, validates the candidate with the running FreeRADIUS image before any restart, and only then restarts the daemon. If rendering, validation or restart fails, it restores the exact pre-run allowlist and attempts to restart FreeRADIUS with that previous configuration. It does not change RouterOS settings or touch host firewall rules. A successful command confirms the container returned to a running state; still inspect the FreeRADIUS startup log and perform a real RADIUS authentication from the changed NAS before treating the change as operationally accepted. For first-time startup, follow the controlled deployment procedure rather than this running-service reconciliation script.


## RouterOS remote syslog collection

The optional `routeros-logging` Compose profile runs Vector as a private UDP syslog receiver and Loki as the local log store. Loki's HTTP query port is bound to host loopback by default; Vector's UDP listener is also loopback-only until the operator explicitly binds it to the private server-side NAS network address. No public ingress is required.

Set the server's private interface address in the deployment `.env` (replace the example with the actual interface address):

```dotenv
MWC_SYSLOG_BIND_IP=<private-server-ip>
# Keep Loki query access local to the server:
Loki is fixed to host loopback (`127.0.0.1:3100`); do not expose or override that binding.
```

Start the profile:

```sh
docker compose -f infra/production/docker-compose.yml --profile routeros-logging up -d loki routeros-syslog
```

Before configuring routers, add a host firewall rule allowing UDP destination port 5514 only from the exact registered NAS source IP addresses. Do not allow the entire subscriber VLAN, general LAN, or the public Internet.

Install the persistent allowlist policy after Docker is running (from the repository root). Use the server's actual private interface IP and comma-separated exact NAS source IPs; the installer validates both and requires interactive confirmation:

```sh
sudo env MWC_SYSLOG_BIND_IPV4=<private-server-ip> \
  MWC_SYSLOG_NAS_IPV4S=<nas-ip-1,nas-ip-2> \
  bash scripts/security/install-routeros-syslog-firewall.sh
```

Set `MWC_SYSLOG_BIND_IP` in the production `.env` to the same private server IP before starting the Compose profile. The firewall installer creates a dedicated INPUT and DOCKER-USER allowlist and persists it through systemd. Review the generated unit and rules on the host after installation.
 RouterOS remote syslog uses UDP and does not encrypt or authenticate messages; keep it on a trusted management network and treat received messages as untrusted input. Loki is unauthenticated inside the Compose network, so do not publish its port on a non-loopback address or expose it through the reverse proxy.

Example RouterOS commands (apply to one router at a time, after the server listener and firewall rule are ready):

```routeros
/system logging action add name=mwc-remote target=remote remote=<private-server-ip> remote-port=5514 bsd-syslog=yes
/system logging add topics=critical action=mwc-remote
/system logging add topics=error action=mwc-remote
/system logging add topics=warning action=mwc-remote
/system logging add topics=radius action=mwc-remote
/system logging add topics=hotspot action=mwc-remote
/system logging add topics=ppp action=mwc-remote
/system logging add topics=account action=mwc-remote
/system logging add topics=interface action=mwc-remote
```

Do not blindly add the broad `info` topic on a busy router; it can create substantial log volume. Check existing `/system logging` rules first to avoid duplicate forwarding. Vector stores the observed source IP, RouterOS identity, facility and severity as JSON event fields. Loki labels are intentionally static (`source=routeros`) to prevent high-cardinality label injection. Query with `{source="routeros"} | json | nas_source_ip="<registered-nas-ip>"` and map the JSON source IP to the immutable NAS code.

Query recent RouterOS messages locally on the server:

```sh
curl -G --silent http://127.0.0.1:3100/loki/api/v1/query_range \
  --data-urlencode 'query={source="routeros",nas_ip="<registered-nas-ip>"}' \
  --data-urlencode 'limit=100' \
  --data-urlencode 'direction=BACKWARD' \
  --data-urlencode "start=$(date -u -d '1 hour ago' +%s%N)" \
  --data-urlencode "end=$(date -u +%s%N)"
```

Use short retention and protected backups for the Loki volume; RouterOS messages may contain subscriber identifiers and device addresses. Confirm collection with a controlled router log event and verify the source IP/identity labels before relying on it. Syslog receipt is not proof of RADIUS accounting delivery or CoA success; correlate it with the application's RADIUS and EnforcementLog records.

## RouterOS management health monitoring

The authenticated `POST /api/cron/nas-health` worker probes ONLINE MikroTik records that have RouterOS REST credentials configured. It calls the pinned, HTTPS-only `/rest/system/resource` endpoint at the exact registered NAS IPv4 address; redirects, DNS aliases, alternate IPs and untrusted TLS certificates are not accepted. Probes run with a bounded concurrency of five and an eight-second request deadline.

A successful probe advances `NASDevice.managementLastSeenAt` and refreshes `softwareVersion` when RouterOS returns a version. The existing `NASDevice.lastSeenAt` remains the RADIUS authentication activity timestamp; the two signals are intentionally stored and displayed separately. A failed probe emits a privacy-safe warning with a NAS fingerprint and error class. It deliberately does not flip the operator-managed `status` field to OFFLINE: a transient management-plane failure must not automatically remove a NAS from the RADIUS client allowlist or interrupt subscriber service. RADIUS/accounting reachability and RouterOS management reachability are separate signals. NAS records without API credentials are counted as not configured, not reported as reachable.

Enable the optional monitor only after setting a dedicated random secret of at least 32 bytes in the production `.env`:

```sh
NAS_HEALTH_CRON_SECRET="$(openssl rand -hex 32)"
# Store the value securely in the deployment .env/secret manager.
docker compose -f infra/production/docker-compose.yml --profile nas-monitoring up -d nas-health-monitor
```

The monitor invokes the private application endpoint every 60 seconds. Do not expose the endpoint or RouterOS REST API publicly. Allow the application host to reach each NAS management address only over the private management network, and restrict RouterOS API users to the minimum read-only policy required for `/system/resource`. The health monitor does not test CoA/Disconnect delivery; those require controlled enforcement tests and validated ACKs. NAS rows without RouterOS API configuration still require RADIUS accounting evidence or an explicitly designed vendor-specific probe.

## NAS source binding, private management and credential encryption

### Session identity binding

For an existing accounting session, NAS identity, subscriber/service ownership and the first observed Calling-Station-Id are immutable bindings. A later packet that changes the MAC is quarantined as `CALLING_STATION_MISMATCH`; it cannot rewrite the session's device identity or redirect a targeted CoA/Disconnect. Correct the NAS session lifecycle and start a fresh session rather than editing the historical binding.

### Public portal request bounds

The public voucher-connect and MikroTik CHAP hand-back endpoints accept JSON objects up to 16 KiB. The limit is enforced while reading the request stream, not only from the caller-supplied `Content-Length` header; larger bodies receive HTTP 413. Keep the RouterOS hand-back fields compact (voucher code, MAC, client IP, NAS code, CHAP ID/challenge and optional destination URL). Audit traces retain bounded metadata only: at most 20 query entries, 256 characters per non-sensitive query value, and 40 parameter names. Do not increase these limits without reviewing the database audit-write cost and confirming the RouterOS template's actual payload requirements.

### Voucher attempt throttling

The public voucher-connect and MikroTik CHAP hand-back routes keep broad shared-egress IP safety ceilings and per-device flood ceilings. Tight voucher failure buckets are incremented only after a failed redemption, scoped by a hashed voucher code and device/IP. They are not checked before a valid redemption, so an attacker cannot exhaust a shared-IP voucher bucket and lock out the legitimate holder. Do not reintroduce a pre-connect per-voucher hard lockout.

### Accounting counter plausibility

RADIUS octet and gigaword attributes are validated as unsigned 32-bit values. Combined cumulative upload plus download above 100 TiB per session is rejected as `COUNTER_IMPLAUSIBLE`; malformed/out-of-range attributes are rejected as `COUNTER_INVALID`. These events are not clamped, charged, or allowed to advance the session baseline, preventing a forged counter from exhausting a subscriber's allowance or triggering FUP/CoA. Investigate FreeRADIUS REST failures and the RADIUS audit trail before changing the ceiling. Confirm NAS gigaword behaviour on staging before release.

### Accounting event ordering and counter resets

FreeRADIUS forwards `Acct-Delay-Time` and `Acct-Session-Time`. The platform estimates the NAS event time from the delay attribute and rejects packets whose session time regresses within the same session key. Session time is optional on the wire: ordinary monotonic counters can still be processed when it is absent. A lower octet counter is accepted as a new counter epoch only when session time is present and has strictly advanced; otherwise the packet is recorded as `COUNTER_RESET_UNCONFIRMED` and is not charged. Stale packets are retained as unprocessed anomalies for investigation. `Accounting-Stop` is terminal: an identical retransmission is idempotent, while a later changed Stop or late Start/Interim is rejected without mutating session counters or usage. Investigate `SESSION_TIME_REGRESSION` and `COUNTER_RESET_UNCONFIRMED` anomalies; establish a fresh RADIUS session after a confirmed NAS counter reset.

Accounting-event insertion, session-counter advancement, and subscription/promo/rollover usage attribution are committed in one database transaction. A failure before commit rolls back all of them; it cannot advance the RADIUS baseline while losing the usage deduction. Immediate FUP evaluation runs after commit. The Compose `fup-reconcile` worker also runs the full FUP sweep every 60 seconds, so a transient failure in that post-commit evaluation is caught up without waiting for another subscriber packet. Confirm this worker is running and inspect its logs alongside `FupEvent` and `EnforcementLog` during staging.

### RADIUS source identity

FreeRADIUS supplies `Packet-Src-IP-Address` to both REST authorize and accounting calls. The application compares this observed packet source with the exact `NASDevice.ipAddress` row selected by `NAS-Identifier`. `NAS-IP-Address` is retained only as packet metadata and is not proof of origin. Production rejects a missing source IP or a mismatch. For MikroTik, set `/radius src-address` to the registered NAS `ipAddress`; do not rely on RouterOS selecting an interface address implicitly. If FreeRADIUS is behind NAT, register the stable source address actually observed by FreeRADIUS and ensure the NAT mapping is stable.

### Private RouterOS management

The RouterOS API URL host must be the exact IPv4 literal registered in that NAS row. Hostnames, DNS aliases, alternate IPs, URL credentials, paths and redirects are rejected. The socket is pinned to the registered address. Production requires HTTPS with normal certificate verification; install a certificate trusted by the application host and containing the NAS IP in its SAN. Do not disable TLS verification to accommodate RouterOS's default self-signed certificate. The HTTP exception is restricted to the explicit non-production loopback simulator.

For MikroTik RouterOS, the CoA/Disconnect listener authenticates incoming requests with the shared secret of the matching `/radius` entry. The encrypted NAS `coaSecret` is the per-device RADIUS/CoA secret and must match that router's `/radius` entry. The Admin API rejects duplicate values across NAS devices. Do not configure a separate CoA secret on MikroTik. Every ONLINE NAS must be provisioned with an explicit secret; production no longer falls back to a global `NAS_RADIUS_SECRET`. The isolated lab stack retains that environment variable only for its simulator fixture.

The generated RouterOS configuration pins `/radius` with `src-address=<NASDevice.ipAddress>`, so the source seen by FreeRADIUS matches the DB record. It configures the CoA listener with `/radius incoming set accept=yes port=<coaPort>` (the RouterOS incoming menu is a singleton; do not use `add`) and adds a narrowly scoped input rule for UDP CoA from the configured RADIUS server address. Confirm `RADIUS_HOST` is the source address the NAS actually sees after Docker/host NAT.

The application-level exact-IP pin is not a substitute for host firewall policy. Before enabling the API adapter in production, allow the application container/host to reach only the registered NAS management IPs on TCP 443 (or the explicitly approved management port), and deny other private-network egress from that workload. Apply firewall rules with a tested rollback path; do not flush or replace existing host firewall chains.

The repository has two separate, scoped firewall controls:

1. **RADIUS ingress (`mwc-radius-firewall.sh`)** restricts UDP 1812/1813 to exact registered NAS source IPs. It covers both host INPUT (userland-proxy path) and Docker DOCKER-USER (DNAT path), and explicitly blocks IPv6 RADIUS ingress. The installer creates a systemd oneshot service that reapplies the owned rules after Docker restarts. It does not restart Docker or FreeRADIUS, modify UFW, or flush unrelated chains. Allowed packets RETURN to the existing INPUT/DOCKER-USER policy rather than bypassing it; confirm that the host's existing firewall permits the registered NAS traffic.
2. **App private egress (`nas-egress-firewall.sh`)** allows the resolved Compose PostgreSQL/Redis endpoints and only the exact operator-listed RFC1918 NAS management endpoints, then drops other private/link-local/CGNAT IPv4 destinations from the app container. It does not exempt established connections; review the impact on existing app-to-private-network flows before applying. It defaults to dry-run and changes only its dedicated DOCKER-USER chain.

First install the RADIUS ingress policy after confirming every ONLINE NAS source IP in Admin → Network. The installer requires typing the explicit confirmation phrase before creating the persistent service:

```bash
MWC_RADIUS_BIND_IPV4="10.22.32.10" \
MWC_RADIUS_NAS_IPV4S="10.22.32.1" \
  sudo --preserve-env=MWC_RADIUS_BIND_IPV4,MWC_RADIUS_NAS_IPV4S \
  bash scripts/security/install-radius-firewall.sh

# Inspect the persistent service and exact rules:
sudo systemctl status mwc-radius-firewall.service --no-pager
sudo iptables -S MWC-RADIUS-IN
sudo iptables -S MWC-RADIUS-DOCKER
sudo ip6tables -S MWC-RADIUS6-IN
```

Then review and apply the app egress policy:

```bash
# Review only; no firewall state changes:
HFX_NAS_EGRESS_ALLOWLIST="10.22.32.1:443/tcp,10.22.32.1:3799/udp" \
  sudo --preserve-env=HFX_NAS_EGRESS_ALLOWLIST \
  bash scripts/security/nas-egress-firewall.sh --dry-run

# Apply only after confirming app, PostgreSQL, Redis and NAS endpoints:
HFX_NAS_EGRESS_ALLOWLIST="10.22.32.1:443/tcp,10.22.32.1:3799/udp" \
  sudo --preserve-env=HFX_NAS_EGRESS_ALLOWLIST \
  bash scripts/security/nas-egress-firewall.sh --apply

# Remove only the app-egress MWC-NAS-EGRESS chain/jumps:
sudo bash scripts/security/nas-egress-firewall.sh --remove

# Remove only the persistent RADIUS ingress MWC-owned chains/service:
sudo bash scripts/security/remove-radius-firewall.sh
```

Keep `MWC_RADIUS_NAS_IPV4S` identical to the IPv4 source addresses of every ONLINE NAS in Admin. Update and reinstall the persistent service whenever a NAS source IP or online state changes. Keep `HFX_NAS_EGRESS_ALLOWLIST` aligned with the exact NAS management/CoA endpoints. Re-run the egress dry-run after container recreation because Docker may assign a new app-container IP. The egress policy intentionally refuses dual-stack app/dependency networks until equivalent IPv6 egress restrictions are designed and verified. For the physical RB5009, use TCP 443 only if RouterOS REST is configured with a trusted certificate; do not weaken TLS to make the API check pass.

### Encrypt existing NAS credentials

`apiSecret` and `coaSecret` are stored as AES-256-GCM ciphertext, bound to NAS code and credential purpose. Set a dedicated stable key; do not reuse `RADIUS_REST_SECRET`, any per-NAS RADIUS/CoA secret, or the lab-only `NAS_RADIUS_SECRET`. Legacy lab shared-secret literals were present in earlier repository history. Removing them from the current tree does not erase Git history: treat every former lab default as compromised and never reuse it. Generate fresh values for each production NAS, `RADIUS_REST_SECRET`, and any RouterOS API credential that may have reused a sample value; rotate each RouterOS `/radius` entry and FreeRADIUS client secret together.

```sh
# Generate once and store in the deployment secret manager / protected .env.
openssl rand -hex 32
# Set HFX_NAS_CREDENTIAL_KEY=<64 hex characters>

# Back up the database and preserve the key before proceeding.
bun scripts/maintenance/encrypt-nas-credentials.ts
bun scripts/maintenance/encrypt-nas-credentials.ts --apply
```

The migration is transactional and idempotent. Production refuses legacy plaintext NAS credentials, so encrypt existing rows before deploying the code that requires `HFX_NAS_CREDENTIAL_KEY`. Losing or changing the key makes encrypted NAS API/CoA credentials unrecoverable; restore the matching key from secure backup or re-enter/rotate the NAS credentials. Never commit the key or database backup.

### NAS source IP uniqueness

The migration `20261223000000_unique_nas_source_ip` creates a unique index on `NASDevice.ipAddress`. It deliberately aborts if legacy duplicate addresses exist or if an address is IPv6, CIDR, host:port or non-canonical. Convert every NAS row to its canonical bare IPv4 source address, resolve duplicates, and confirm the actual FreeRADIUS-observed source IP before retrying migration.

### RADIUS secret rotation

Rotate a NAS secret one device at a time during a coordinated maintenance window: update the RouterOS `/radius` and incoming CoA configuration, update that NAS's encrypted `coaSecret` through Admin → Network, regenerate the FreeRADIUS client include, then restart FreeRADIUS. Do not reuse the value on another NAS. The helper `scripts/dev/rotate-radius-secret.sh` is for the isolated lab and REST shared-secret workflow; it does not rotate production per-NAS secrets. Keep the previous NAS secret available for rollback until Access-Request, accounting and CoA ACK checks succeed. A partial rotation causes authentication or CoA timeouts.

### Multi-NAS limitation

Production FreeRADIUS builds its client allowlist from all ONLINE NASDevice rows and their encrypted per-NAS shared-secret records. The observed source-IP check is defense in depth, not a replacement for the per-NAS shared secret. Each NAS has an independent secret; the renderer rejects duplicate secrets, duplicate addresses and unsupported vendor values before writing the mode-0600 generated file. Changes are not hot-reloaded: rerun the `radius-client-render` Compose service and restart FreeRADIUS in a controlled window. Physical multi-NAS rollout still requires hardware acceptance for each vendor.

### Scoped Docker egress firewall (opt-in)

The app container uses a pinned NAS transport, but host-level egress filtering is an additional defense. The script below scopes rules to the current app container IPv4 addresses only; it does not flush or replace existing host firewall chains. It refuses to apply if the app container has IPv6 addresses, because equivalent IPv6 policy must be installed and verified first.

Review the dry-run output and exact endpoints before applying. Include RouterOS HTTPS and the NAS CoA UDP port (or the configured custom ports):

```sh
COMPOSE_FILE=infra/production/docker-compose.yml \
HFX_NAS_EGRESS_ALLOWLIST=10.22.32.1:443/tcp,10.22.32.1:3799/udp \
  bash scripts/security/nas-egress-firewall.sh --dry-run

# Apply only after confirming the displayed app source IPs and NAS endpoints.
sudo env COMPOSE_FILE=infra/production/docker-compose.yml \
  HFX_NAS_EGRESS_ALLOWLIST=10.22.32.1:443/tcp,10.22.32.1:3799/udp \
  bash scripts/security/nas-egress-firewall.sh --apply

# Roll back only this script's dedicated chain and jumps.
sudo bash scripts/security/nas-egress-firewall.sh --remove
```

Run the script again after recreating the app container because Docker may assign new container IPs. The script also discovers the same Compose project's PostgreSQL and Redis container IPs and permits their required TCP ports (5432 and 6379); it refuses to apply if either dependency is not running or is dual-stack. It allows only those dependency endpoints plus the listed NAS destination/protocol/port combinations, then drops other private, loopback, link-local, CGNAT and special-use IPv4 egress from the app container. Established flows are preserved during rollout. It does not change the NAS firewall or inbound client traffic. Re-run after app or dependency container recreation because container IPs can change. Do not apply without reviewing other app dependencies that legitimately require private-network egress.
