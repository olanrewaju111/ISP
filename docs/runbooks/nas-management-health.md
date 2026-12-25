# NAS management-plane health monitoring

The optional `nas-monitoring` Compose profile polls configured ONLINE MikroTik NAS devices through the existing pinned RouterOS REST transport. It is separate from RADIUS accounting and does not change the operator-managed NAS status.

## Security and behavior
- Requests to `/api/cron/nas-health` require a dedicated `NAS_HEALTH_CRON_SECRET` of at least 32 bytes and a constant-time bearer comparison.
- Only HTTPS URLs whose host is the exact registered NAS IPv4 address are accepted. DNS names, redirects, credentials in URLs, paths, query strings, and HTTP are rejected.
- The RouterOS API secret is decrypted using the existing per-NAS context and is never logged. TLS verification stays enabled; install a trusted certificate with the NAS IP in its SAN.
- Each request probes a rotating batch of at most 50 NAS devices with concurrency 20 and an 8-second per-device timeout. The scheduler runs every 60 seconds; a 500-device fleet is swept in approximately 10 minutes, and larger fleets continue rotating without starving NAS records beyond a fixed first page.
- Successful probes update `managementLastSeenAt` and may refresh the RouterOS software version. They do not update `lastSeenAt`, which remains tied to RADIUS/control-plane activity, and never flip `status`.
- Probe failures log only a keyed NAS fingerprint and error class. Without a valid HFX_LOG_FINGERPRINT_SECRET, the fingerprint is omitted.

## Enable
Generate a dedicated secret and add it to the production `.env`:

    NAS_HEALTH_CRON_SECRET=<64 hex characters from openssl rand -hex 32>

Start the optional profile:

    docker compose -f infra/production/docker-compose.yml --profile nas-monitoring up -d nas-health-monitor

If the secret is missing or shorter than 32 bytes, the monitor refuses to start or the endpoint returns 401. The profile is opt-in and is not started by the normal production Compose deployment.

## Verify
Check scheduler logs:

    docker compose -f infra/production/docker-compose.yml logs --tail=100 nas-health-monitor

Inspect `managementLastSeenAt` separately from `lastSeenAt` in the NAS management view/database. A management-plane success does not prove RADIUS accounting, CoA/Disconnect ACK, or subscriber traffic forwarding.