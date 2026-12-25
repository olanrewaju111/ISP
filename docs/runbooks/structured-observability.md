# Structured observability

The application logger is disabled by default. Enable it per deployment through environment variables; do not put credentials in log configuration.

## Enable in staging

Set the following in the deployment environment or untracked .env file:

    HFX_LOG_ENABLED=1
    HFX_LOG_REDACT_SENSITIVE=1
    HFX_LOG_LEVEL=debug
    HFX_LOG_HTTP_ENABLED=1
    HFX_LOG_DATABASE_ENABLED=1
    HFX_LOG_PROCESS_ENABLED=1
    HFX_LOG_CRON_ENABLED=1
    HFX_LOG_STACKS=0
    HFX_LOG_SERVICE=myworldconnect-staging

Restart/recreate the application container after changing environment variables. Set HFX_LOG_ENABLED=0 to disable structured application logging. Individual categories can be disabled with their category switch. `HFX_LOG_REDACT_SENSITIVE=1` (default) redacts sensitive fields and URL query values. In non-production only, it may be set to `0` for controlled, isolated troubleshooting; production always forces sensitive redaction regardless of this setting. Disabling redaction outside production can write passwords, tokens, voucher codes, session identifiers, and other sensitive values into logs. Restore `1` immediately afterward and restrict/rotate any logs produced while redaction was off. Restart/recreate the app container after changing it.

## Current instrumentation

- Global Next.js 16 Proxy: server-generated request trace ID, HTTP method, pathname, query count and query-key names, content type, and proxy duration. It does not log query values, request bodies, referer values, or headers wholesale. The client-supplied trace header is overwritten before the route receives it.
- Outgoing redirects: central `handle()` response logging captures status and a sanitized `Location` for API routes using the shared handler. Direct handlers log only where explicitly instrumented; the ad click 302 uses the same sanitized response logger.
- Next.js instrumentation: uncaught request/route/render error class and route context; raw request headers and error messages are not emitted.
- Prisma: query duration, target, SQL fingerprint/length, and parameter byte/count metadata. Raw SQL and parameter values are deliberately not logged; warning/error message content is represented by a fingerprint and length.
- Shared logger: structured JSON events, category and severity filtering, URL parsing, duplicate query parameters, nested percent-encoding indicators, key/inline credential redaction, an allowlist of bounded safe URL query values, span lifecycle helper, and subprocess lifecycle helper. Unsafe URL fingerprints use a dedicated HMAC key when configured and are omitted otherwise. Keep redaction enabled.
- HotSpot hand-back and connect: selected diagnostic stages are emitted as structured log events only when structured logging and the HotSpot category are enabled; they do not create high-volume durable audit rows. URL/query snapshots retain only a small allowlist of bounded display values and safely parse nested redirect targets. Voucher codes, caller IPs, MACs, NAS codes, CHAP challenges, subscription references, and user-agent values use optional keyed HMAC fingerprints and are omitted when the fingerprint key is absent.
- RADIUS authorize/accounting: correlated request, parsed lifecycle attributes, processing outcome, anomaly and duration events. Usernames, session identifiers, caller/source IPs, and user-agent values use optional keyed HMAC fingerprints or are masked rather than logged raw.
- NAS health monitor: authenticated scheduled RouterOS REST probes for ONLINE MikroTik devices with management credentials. Success updates `NASDevice.managementLastSeenAt` and observed RouterOS version; failures emit warning events with an optional keyed NAS fingerprint without changing the operator-managed ONLINE/OFFLINE status. This is management-plane health, not proof of RADIUS or CoA reachability.
- RouterOS remote syslog: optional Vector UDP receiver forwards private-network RouterOS messages into local Loki storage. Only the static `source=routeros` label is indexed; observed source IP, router identity, facility and severity remain JSON fields to avoid high-cardinality labels. This is a separate appliance telemetry stream; UDP syslog is unauthenticated/unencrypted and must be firewalled to exact NAS source IPs. Loki query access is fixed to host loopback.

## AAA infrastructure and RouterOS coverage boundaries

The application-side RADIUS events above cover requests that reach the platform authorize/accounting REST endpoints. They do not replace FreeRADIUS daemon logs or RouterOS appliance logs.

- FreeRADIUS emits daemon operational output to container stdout. Authentication request detail logging is disabled in `infra/freeradius/etc/radiusd.conf` (`auth`, `auth_badpass`, and `auth_goodpass` are all off) so failed credentials and raw request attributes are not copied into daemon logs. The platform's correlated, fingerprinted authorize/accounting events are the primary per-request audit trail. Keep FreeRADIUS startup, configuration, socket, REST-upstream, and daemon failure output available to operators.
- NAS management coverage includes registry/source-IP validation, per-device credential rendering/reconciliation, administrative audit, and an optional authenticated RouterOS REST health monitor. Successful probes update `managementLastSeenAt`, separate from RADIUS `lastSeenAt`; failed probes do not alter the operator-managed ONLINE/OFFLINE state. A NAS marked ONLINE in the database is not proof that it is reachable or exchanging RADIUS packets.
- RouterOS-side event collection is optional, not enabled by default. The `routeros-logging` Compose profile runs Vector and Loki and accepts UDP syslog only on the configured private host interface; a host firewall allowlist must restrict ingress to exact NAS source IPs. RouterOS UDP syslog is unauthenticated and unencrypted. Physical router delivery, identity mapping, retention, and alerting remain unverified until tested on each deployed NAS.
- The default production Compose profile does not start Loki or Vector. The optional syslog profile stores logs in local Docker volumes and does not provide high availability, authenticated syslog, off-host backup, or alerting. Container stdout visibility depends on the Docker logging driver/host operations. Configure rotation, retention, access control, alerting, and backup at the host/platform layer before production.

Do not describe RADIUS/NAS/MikroTik observability as complete until RouterOS remote logging and a real-device test prove that router events arrive, retain their NAS identity and timestamps, and can be correlated with the application and FreeRADIUS request/session identifiers.

## Instrumenting actions, cron jobs, and subprocesses

Wrap a business operation with logSpan from @/lib/observability:

    const result = await logSpan("cron", "voucher-expiry-sweep", { batchSize }, async () => {
      return runVoucherExpirySweep();
    });

Use runSubprocess for child processes instead of raw spawn where practical. It records command identity, argument fingerprints, duration, exit code, and output fingerprints/byte counts, but never prints raw arguments or command output.

## Security and retention

Passwords, authorization headers, cookies, tokens, API keys, private/shared secrets, voucher codes, OTPs, CHAP values, signatures, and session identifiers are redacted by key. Do not add secret-bearing fields under innocuous names. SQL parameter values and subprocess output are not written verbatim. Use staging first, restrict log access, configure retention/rotation at the container logging driver or log collector, and avoid enabling stack traces in production unless incident response requires them.

This is an instrumentation foundation, not a claim that every business function, cron handler, external provider, or subprocess has already been wrapped. New code should use logEvent, logSpan, and runSubprocess; remaining legacy flows require incremental instrumentation and verification.