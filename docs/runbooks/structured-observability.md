# Structured observability and AAA logging

## Enable application logs
The structured application logger is disabled by default. Enable it in a controlled staging environment:

    HFX_LOG_ENABLED=1
    HFX_LOG_REDACT_SENSITIVE=1
    HFX_LOG_LEVEL=info
    HFX_LOG_HTTP_ENABLED=1
    HFX_LOG_DATABASE_ENABLED=0
    HFX_LOG_PROCESS_ENABLED=1
    HFX_LOG_CRON_ENABLED=1
    HFX_LOG_RADIUS_ENABLED=1
    HFX_LOG_SERVICE=myworldconnect-staging

Keep HFX_LOG_REDACT_SENSITIVE=1 in production. Do not disable production redaction. Database query timing/fingerprinting runs only when database debug logging is explicitly enabled; raw SQL and parameter values are never emitted.

Optional stable pseudonymous fingerprints require HFX_LOG_FINGERPRINT_SECRET to be exactly 64 hexadecimal characters (32 random bytes). Generate with:

    openssl rand -hex 32

If the key is missing or malformed, fingerprints are omitted rather than generated with reversible unkeyed hashes. Keep this key separate from RADIUS, NAS, payment-provider and application credential keys.

## Correlation and event coverage
- The Next.js proxy generates/validates UUIDv4 request correlation and forwards it as X-MWC-Trace-Id. Shared API handlers log response status, sanitized redirect location, content type/cache policy and duration; they return the validated trace ID in the response header.
- Captive portal voucher-connect and MikroTik CHAP hand-back events use the same validated trace ID across the flow. They use bounded JSON parsing and structured stage events; they do not create multiple durable audit rows per public request.
- RADIUS authorize/accounting REST requests emit structured, correlated lifecycle events. Subscriber, session, MAC and IP identifiers are fingerprinted or masked; raw credentials, CHAP values and packet bodies are not logged.
- Outbound RFC 5176 CoA/Disconnect emits `radius.coa.request_started`, `radius.coa.ack_validated`, `radius.coa.nak_validated`, `radius.coa.response_timeout` and `radius.coa.transport_failed`. Events carry the enforcement correlation ID, operation, request/response code, duration and (only when the dedicated fingerprint key is configured) a keyed NAS-IP fingerprint. Rejected peer/authenticator response counts are aggregated until timeout; individual hostile datagrams are never logged.
- OTP delivery emits `otp.delivery.started`, per-channel `otp.delivery.channel_completed` / `otp.delivery.channel_failed`, and `otp.delivery.completed`. Events carry a challenge correlation ID, purpose, channel, delivery outcome and duration only; no code, recipient, message body, provider response or credential is included. OTP audit rows use a generic actor label and an opaque correlation ID when no customer-account ID is available; raw email is not used as an actor or entity identifier.
- Payment reconciliation emits `payment.reconciliation.started`, `payment.reconciliation.query_failed`, item-level failure/lease-release events and `payment.reconciliation.completed`, all joined by one run correlation ID. Candidate-query failures return a bounded 500 response; provider references and payment/customer identifiers are not included in log payloads.
- The operations processor emits `processor.run.started`, `processor.run.completed` and `processor.run.failed`, with duration and bounded aggregate counters. Logging exceptions are swallowed so telemetry cannot change processor outcomes.
- Scheduled workers emit bounded lifecycle events for claim, success, retry, escalation and duration. Provider/transport errors are reduced to safe error classes or application-owned reasons.
- NAS management health is separate from RADIUS activity. Successful RouterOS REST probes update managementLastSeenAt only; lastSeenAt remains tied to RADIUS/control-plane activity and operator-managed ONLINE/OFFLINE status is never auto-mutated.
- Optional RouterOS syslog is collected by Vector and stored in local Loki. Loki query access is loopback-only; UDP/5514 is bound to the private management interface and must be firewalled to exact registered NAS source IPs. NAS IP and router identity remain JSON fields, not Loki labels.

## FreeRADIUS and MikroTik boundaries
FreeRADIUS sends daemon operational output to container stdout. Raw request detail and bad-password logging are disabled in infra/freeradius/etc/radiusd.conf to avoid copying credentials and raw RADIUS attributes into daemon logs. The platform authorize/accounting endpoints provide the structured per-request lifecycle events for requests that reach the REST module.

RouterOS syslog is unauthenticated and unencrypted UDP. Treat messages as untrusted operational telemetry, restrict the management network and source allowlist, and configure retention/rotation and access control on the host. A received syslog event proves only that a UDP message reached the collector.

## Verification boundaries
CI validates configuration, builds and synthetic integration journeys. It does not prove that physical MikroTik devices deliver syslog, that a real RADIUS Access-Request is accepted, or that CoA/Disconnect receives ACK and terminates an active subscriber session. Those require a real NAS/FreeRADIUS lab test with correlated router, FreeRADIUS and application evidence.

Do not describe NAS/RADIUS/MikroTik observability as end-to-end complete until physical validation proves event arrival, identity/timestamp preservation and correlation across the router, FreeRADIUS and application. Keep log retention limited, restrict access and never put raw credentials or subscriber identifiers in custom log fields.
