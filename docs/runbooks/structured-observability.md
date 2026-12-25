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

Restart/recreate the application container after changing environment variables. Set HFX_LOG_ENABLED=0 to disable structured application logging. Individual categories can be disabled with their category switch. `HFX_LOG_REDACT_SENSITIVE=1` (default) redacts sensitive fields and URL query values. Set it to `0` to disable key-based and inline credential redaction for controlled, isolated troubleshooting only; this can write passwords, tokens, voucher codes, session identifiers, and other sensitive values into logs. Restore `1` immediately afterward and restrict/rotate any logs produced while redaction was off. Restart/recreate the app container after changing it.

## Current instrumentation

- Global Next.js 16 Proxy: server-generated request trace ID, HTTP method, pathname, query count and query-key names, content type, and proxy duration. It does not log query values, request bodies, referer values, or headers wholesale. The client-supplied trace header is overwritten before the route receives it.
- Outgoing redirects: central `handle()` response logging captures status and a sanitized `Location` for API routes using the shared handler. Direct handlers log only where explicitly instrumented; the ad click 302 uses the same sanitized response logger.
- Next.js instrumentation: uncaught request/route/render error class and route context; raw request headers and error messages are not emitted.
- Prisma: query duration, target, SQL fingerprint/length, and parameter byte/count metadata. Raw SQL and parameter values are deliberately not logged; warning/error message content is represented by a fingerprint and length.
- Shared logger: structured JSON events, category and severity filtering, URL parsing, duplicate query parameters, nested percent-encoding indicators, key/inline credential redaction, span lifecycle helper, and subprocess lifecycle helper. Keep redaction enabled.
- HotSpot hand-back and connect: selected diagnostic stages are written to the audit trail only when structured logging and the HotSpot category are enabled. URL/query snapshots redact credential and personal-identifier query keys; caller IPs and subscription references are fingerprinted. User-agent values are fingerprinted, not stored raw.
- RADIUS authorize/accounting: correlated request, parsed lifecycle attributes, processing outcome, anomaly and duration events. Usernames, session identifiers, caller/source IPs, and user-agent values are fingerprinted or masked rather than logged raw.

## Instrumenting actions, cron jobs, and subprocesses

Wrap a business operation with logSpan from @/lib/observability:

    const result = await logSpan("cron", "voucher-expiry-sweep", { batchSize }, async () => {
      return runVoucherExpirySweep();
    });

Use runSubprocess for child processes instead of raw spawn where practical. It records command identity, argument fingerprints, duration, exit code, and output fingerprints/byte counts, but never prints raw arguments or command output.

## Security and retention

Passwords, authorization headers, cookies, tokens, API keys, private/shared secrets, voucher codes, OTPs, CHAP values, signatures, and session identifiers are redacted by key. Do not add secret-bearing fields under innocuous names. SQL parameter values and subprocess output are not written verbatim. Use staging first, restrict log access, configure retention/rotation at the container logging driver or log collector, and avoid enabling stack traces in production unless incident response requires them.

This is an instrumentation foundation, not a claim that every business function, cron handler, external provider, or subprocess has already been wrapped. New code should use logEvent, logSpan, and runSubprocess; remaining legacy flows require incremental instrumentation and verification.
