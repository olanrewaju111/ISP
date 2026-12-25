# RADIUS, NAS and MikroTik observability

## Correlation model

A single network action should be traceable across the API, database event stream, audit trail and gateway attempt log.

| Activity | Durable evidence | Correlation |
|---|---|---|
| RADIUS Access-Accept / Access-Reject | `AuditLog` actions `RADIUS_AUTH_ACCEPT` / `RADIUS_AUTH_REJECT` | `correlationId`; also returned as `X-Correlation-ID` |
| RADIUS authorization transport rejection | `AuditLog` action `RADIUS_AUTH_TRANSPORT_REJECT` for malformed JSON; sanitized server event for bad shared secrets | `correlationId`; response header `X-Correlation-ID` |
| RADIUS Accounting Start / Interim / Stop | `RadiusAccounting` and `RadiusSession` | `RadiusAccounting.correlationId` matches `AuditLog` action `RADIUS_ACCOUNTING_EVENT` |
| Accounting transport/validation rejection | `AuditLog` action `RADIUS_ACCOUNTING_TRANSPORT_REJECT` | `correlationId`; response header `X-Correlation-ID` |
| NAS reachability test | `AuditLog` action `NAS_DEVICE_TEST` | `correlationId`; includes reachable, unreachable, configured-but-not-probed and not-configured outcomes |
| RouterOS REST / RADIUS CoA enforcement | `EnforcementLog` | `correlationId`, `attempts`, `durationMs`, adapter, status and bounded detail |
| Durable hotspot disconnect retry | `HotspotDisconnectJob` plus `EnforcementLog` | Stable `hotspot-disconnect-<jobId>` correlation; `attempts` increments per worker claim |
| FUP threshold/enforcement | `FupEvent` plus `EnforcementLog` | Shared processor correlation ID across threshold, CoA/Disconnect and applied/failed event |
| Scheduled processor run | `AuditLog` actions `PROCESSOR_RUN_COMPLETED` / `PROCESSOR_RUN_FAILED` | One run-level correlation ID; item-level payment/voucher expiry events use the same ID |

For RADIUS authorization, the route generates one correlation ID and passes it into the decision function. The response carries the ID in `X-Correlation-ID`. Audit records use the same ID. Subscriber usernames and passwords are not copied into authorization transport logs; the audit trail records a masked identity and decision reason.

For accounting, the route passes its correlation ID through `ingestAccounting` and `processAccountingEvent`. Each persisted accounting row and its corresponding audit event therefore share the same ID. Anomalies returned by the accounting processor are acknowledged or retried according to their existing semantics; a transport/validation rejection is audited separately.

## NAS liveness semantics

`NASDevice.lastSeenAt` is advanced only after a verified RADIUS packet source or a successful authenticated RouterOS/CoA control-plane exchange. A failed probe does not refresh it.

The `status` field remains an administrative state. The application does **not** currently run an independent periodic health poll or automatically change a NAS to OFFLINE when `lastSeenAt` becomes stale. Operators should compare status with the last verified contact time.

A RADIUS CoA-only NAS test is intentionally reported as `CONFIGURED_NOT_PROBED`: the safe test action does not send a live Disconnect/CoA packet. A real ACK/NAK test must be performed through a controlled enforcement operation against a staging NAS.

## Security and logging boundaries

- Never log RADIUS shared secrets, NAS API credentials, PAP/CHAP passwords, raw RADIUS packets or full subscriber credential payloads.
- Bad shared-secret attempts emit sanitized structured server-log events containing the observed source IP, route, reason and correlation ID. The in-memory per-IP/global brute-force gate bounds secret verification attempts; repetitive already-blocked traffic is not written as an unbounded stream of audit rows.
- Malformed JSON, invalid accounting status/counters, authorization decisions, accounting outcomes and NAS test outcomes are written to the audit trail. If audit persistence fails, the API logs a sanitized audit-write failure rather than silently claiming that the audit row exists.
- Enforcement logs are operational evidence, not proof that the customer session ended. A successful CoA/Disconnect ACK is stronger evidence; an Accounting-Stop or subsequent session-state reconciliation is the durable termination check.
- If a NAS action succeeds but its `EnforcementLog` insert fails, dispatch returns the real network outcome with `logPersisted: false` and emits `ENFORCEMENT_LOG_PERSISTENCE_FAILED`. Durable disconnect jobs are confirmed rather than blindly re-dispatched; their `lastError` retains the missing-log warning.
- CI and the local NAS simulator validate protocol wiring and log correlation. They do not replace acceptance against the actual MikroTik hardware, FreeRADIUS deployment, routed CoA path, TLS trust and live client accounting.

## PostgreSQL diagnostics

Use a correlation ID from the Network console or the `X-Correlation-ID` response header:

```sql
SELECT "action", "entityType", "entityId", "afterJson", "createdAt"
FROM "AuditLog"
WHERE "correlationId" = '<correlation-id>'
ORDER BY "createdAt";

SELECT "eventType", "acctUniqueId", "processed", "anomaly", "reportedAt", "createdAt"
FROM "RadiusAccounting"
WHERE "correlationId" = '<correlation-id>'
ORDER BY "createdAt";

SELECT "operation", "adapter", "status", "attempts", "durationMs", "detail", "createdAt"
FROM "EnforcementLog"
WHERE "correlationId" = '<correlation-id>'
ORDER BY "createdAt";

SELECT "type", "detail", "createdAt"
FROM "FupEvent"
WHERE "correlationId" = '<correlation-id>'
ORDER BY "createdAt";
```
