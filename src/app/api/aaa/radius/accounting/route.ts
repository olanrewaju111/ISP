// POST /api/aaa/radius/accounting — FreeRADIUS rlm_rest accounting call
// (FR-RAD-004/005/006: Accounting-Start / Interim-Update / Stop; FR-RAD-008/009:
// idempotent, out-of-order tolerant; FR-RAD-011: octets + gigaword counters).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
import { NextRequest, NextResponse } from "next/server";
import { fingerprintLogValue, logEvent } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";
import { ingestAccounting, verifyRadiusSecret, rateLimit, type RadiusAccountingPayload } from "@/lib/aaa/radius";
import { clientIp } from "@/lib/rate-limit";
import { radiusSecretGate, noteRadiusSecretFailure } from "@/lib/aaa/radius-secret-gate";
import { audit, newCorrelationId } from "@/lib/audit";

function n(v: unknown, max = 4294967295): number | undefined {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return undefined;
  if (typeof v !== "number" && typeof v !== "string") return Number.NaN;
  if (typeof v === "string" && !/^\d+$/.test(v.trim())) return Number.NaN;
  const num = Number(v);
  // RADIUS octet/gigaword attributes are unsigned 32-bit integers; session
  // time is separately capped to Prisma Int32. Preserve invalidity as NaN so
  // ingestAccounting rejects the packet instead of treating a bad counter as
  // a missing attribute or clamping it into a valid-looking value.
  return Number.isSafeInteger(num) && num >= 0 && num <= max ? num : Number.NaN;
}

function pick(body: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (body[k] !== undefined && body[k] !== null && body[k] !== "") return body[k];
  }
  return undefined;
}

export async function POST(req: NextRequest) {
  const ip = clientIp(req);
  const correlationId = newCorrelationId("rad-acct");
  const headers = { "X-Correlation-ID": correlationId };
  const reject = async (reason: string, status: number, nasIdentifier = "unknown-nas", extra: Record<string, unknown> = {}) => {
    logEvent("warn", "radius", "accounting.rejected", {
      correlationId, reason, status, nasIdentifier,
      callerIpFingerprint: fingerprintLogValue(ip),
    });
    await audit({
      actor: null, action: "RADIUS_ACCOUNTING_TRANSPORT_REJECT", entityType: "Radius",
      entityId: `NAS:${nasIdentifier}`, after: { reason, callerIpFingerprint: fingerprintLogValue(ip), ...extra },
      source: "radius_rest", correlationId,
    }).catch(() => logEvent("error", "radius", "radius.audit_write_failed", { correlationId, action: "RADIUS_ACCOUNTING_TRANSPORT_REJECT" }));
    return NextResponse.json({ ok: false, error: reason, correlationId }, { status, headers });
  };
  // Brute-force gate BEFORE verification (see authorize route rationale).
  let secretGateAllowed: boolean;
  try {
    secretGateAllowed = (await radiusSecretGate(ip)).allowed;
  } catch {
    logEvent("error", "radius", "transport.secret_gate_unavailable", {
      callerIpFingerprint: fingerprintLogValue(ip), correlationId,
    });
    return NextResponse.json({ error: "RATE_LIMIT_UNAVAILABLE", message: "Authentication service temporarily unavailable" }, { status: 503, headers });
  }
  if (!secretGateAllowed) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many failed attempts" }, { status: 429, headers });
  }
  if (!verifyRadiusSecret(req.headers.get("x-radius-secret"))) {
    try {
      await noteRadiusSecretFailure(ip);
    } catch {
      logEvent("error", "radius", "transport.secret_failure_record_unavailable", {
        callerIpFingerprint: fingerprintLogValue(ip), correlationId,
      });
      return NextResponse.json({ error: "RATE_LIMIT_UNAVAILABLE", message: "Authentication service temporarily unavailable" }, { status: 503, headers });
    }
    logEvent("warn", "radius", "accounting.transport_rejected", { reason: "BAD_SHARED_SECRET", callerIpFingerprint: fingerprintLogValue(ip), correlationId });
    return NextResponse.json({ error: "BAD_SHARED_SECRET", message: "Invalid or missing X-RADIUS-SECRET" }, { status: 401, headers });
  }
  if (!rateLimit(`acct:${ip}`, 12000)) { // 200 accounting events/sec per RADIUS REST caller
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many accounting requests" }, { status: 429, headers });
  }
  const started = Date.now();
  const traceHeader = req.headers.get("x-mwc-trace-id") ?? "";
  const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(traceHeader) ? traceHeader : undefined;
  logEvent("info", "radius", "accounting.request_received", {
    requestId, correlationId,
    callerIpFingerprint: fingerprintLogValue(ip),
    contentType: (req.headers.get("content-type") ?? "").split(";")[0].slice(0, 80),
    userAgentFingerprint: fingerprintLogValue(req.headers.get("user-agent") ?? ""),
  });
  let body: Record<string, unknown>;
  try {
    body = await readJsonObject(req, 32 * 1024);
  } catch (error) {
    return reject(error instanceof RequestBodyTooLargeError ? "BODY_TOO_LARGE" : "BAD_JSON", error instanceof RequestBodyTooLargeError ? 413 : 400);
  }

  const statusRaw = String(pick(body, "statusType", "Acct-Status-Type", "acct-status-type") ?? "").toUpperCase();
  // RFC 2866 / 3580 Acct-Status-Type:
  // 1=Start, 2=Stop, 3=Interim-Update, 7=Accounting-On, 8=Accounting-Off.
  const statusType = statusRaw === "START" || statusRaw === "1"
    ? "START"
    : statusRaw === "STOP" || statusRaw === "2"
      ? "STOP"
      : statusRaw === "INTERIM" || statusRaw === "INTERIM-UPDATE" || statusRaw === "3"
        ? "INTERIM"
        : statusRaw === "ACCOUNTING-ON" || statusRaw === "ON" || statusRaw === "7"
          ? "ACCOUNTING_ON"
          : statusRaw === "ACCOUNTING-OFF" || statusRaw === "OFF" || statusRaw === "8"
            ? "ACCOUNTING_OFF"
            : null;

  if (!statusType) {
    return reject("UNSUPPORTED_ACCT_STATUS_TYPE", 400, String(pick(body, "nasIdentifier", "NAS-Identifier", "nas-identifier") ?? "unknown-nas").slice(0, 60));
  }

  const sessionKey = String(pick(body, "sessionKey", "Acct-Unique-Session-Id", "Acct-Session-Id", "acct-session-id") ?? "");
  const userName = String(pick(body, "userName", "User-Name", "user-name") ?? "");
  const isLifecycleEvent = statusType === "ACCOUNTING_ON" || statusType === "ACCOUNTING_OFF";
  if (!isLifecycleEvent && (!sessionKey || !userName)) {
    return reject("SESSION_KEY_OR_USERNAME_REQUIRED", 400, String(pick(body, "nasIdentifier", "NAS-Identifier", "nas-identifier") ?? "unknown-nas").slice(0, 60), { statusType });
  }

  const nasIdentifier = String(pick(body, "nasIdentifier", "NAS-Identifier", "nas-identifier") ?? "unknown-nas");
  const fieldNames = Object.keys(body).slice(0, 40).map((key) =>
    /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) &&
    !/(password|secret|token|voucher|code|username|session|calling.?station|called.?station|mac|ip|email|phone|credential|authorization|reference)/i.test(key)
      ? key : "[REDACTED_KEY]",
  );
  logEvent("info", "radius", "accounting.payload_parsed", {
    requestId, correlationId, statusType, nasIdentifier,
    usernameFingerprint: userName ? fingerprintLogValue(userName) : null,
    sessionFingerprint: sessionKey ? fingerprintLogValue(sessionKey) : null,
    fieldNames, fieldNamesTruncated: Object.keys(body).length > 40,
  });
  const invalidUnsigned = (value: unknown, max: number) => {
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return false;
    if (typeof value !== "number" && typeof value !== "string") return true;
    if (typeof value === "string" && !/^\d+$/.test(value.trim())) return true;
    const num = Number(value);
    return !Number.isSafeInteger(num) || num < 0 || num > max;
  };
  const rawCounters = [
    [pick(body, "inputOctets", "Acct-Input-Octets"), 0xffffffff],
    [pick(body, "inputGigawords", "Acct-Input-Gigawords"), 0xffffffff],
    [pick(body, "outputOctets", "Acct-Output-Octets"), 0xffffffff],
    [pick(body, "outputGigawords", "Acct-Output-Gigawords"), 0xffffffff],
    [pick(body, "sessionTimeSec", "Acct-Session-Time"), 2147483647],
    [pick(body, "acctDelayTimeSec", "Acct-Delay-Time"), 86400],
  ] as const;
  if (rawCounters.some(([value, max]) => invalidUnsigned(value, max))) {
    return reject("COUNTER_INVALID", 400, nasIdentifier, { statusType });
  }

  const payload: RadiusAccountingPayload = {
    statusType,
    sessionKey,
    acctSessionId: pick(body, "acctSessionId", "Acct-Session-Id", "Acct-Session-ID", "acct-session-id")
      ? String(pick(body, "acctSessionId", "Acct-Session-Id", "Acct-Session-ID", "acct-session-id")).slice(0, 128)
      : undefined,
    userName,
    nasIdentifier,
    nasIp: pick(body, "nasIp", "NAS-IP-Address") ? String(pick(body, "nasIp", "NAS-IP-Address")).slice(0, 45) : undefined,
    radiusSourceIp: pick(body, "radiusSourceIp") ? String(pick(body, "radiusSourceIp")).slice(0, 45) : undefined,
    framedIp: pick(body, "framedIp", "Framed-IP-Address") ? String(pick(body, "framedIp", "Framed-IP-Address")).slice(0, 45) : undefined,
    inputOctets: n(pick(body, "inputOctets", "Acct-Input-Octets")),
    inputGigawords: n(pick(body, "inputGigawords", "Acct-Input-Gigawords")),
    outputOctets: n(pick(body, "outputOctets", "Acct-Output-Octets")),
    outputGigawords: n(pick(body, "outputGigawords", "Acct-Output-Gigawords")),
    sessionTimeSec: n(pick(body, "sessionTimeSec", "Acct-Session-Time"), 2147483647),
    acctDelayTimeSec: n(pick(body, "acctDelayTimeSec", "Acct-Delay-Time"), 86400),
    calledStationId: pick(body, "calledStationId", "Called-Station-Id") ? String(pick(body, "calledStationId", "Called-Station-Id")).slice(0, 64) : undefined,
    callingStationId: pick(body, "callingStationId", "Calling-Station-Id") ? String(pick(body, "callingStationId", "Calling-Station-Id")).slice(0, 64) : undefined,
    correlationId,
  };

  try {
    const result = await ingestAccounting(payload);
    logEvent(result.processed ? "info" : "warn", "radius", "accounting.processed", { requestId, correlationId, statusType, nasIdentifier, processed: result.processed, anomaly: result.anomaly ?? null, sessionId: result.sessionId ?? null, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "RADIUS_ACCOUNTING_EVENT",
      entityType: "RadiusSession",
      entityId: sessionKey ? `RADIUS-SESSION:${fingerprintLogValue(sessionKey) ?? correlationId}` : `NAS:${nasIdentifier}`,
      after: {
        statusType,
        username: userName.startsWith("HFXD-") ? "HFXD-••••••••••" : "masked-subscriber",
        nas: nasIdentifier,
        processed: result.processed,
        anomaly: result.anomaly ?? null,
        sessionId: result.sessionId ?? null,
      },
      source: "radius_rest",
      correlationId,
    }).catch(() => logEvent("error", "radius", "radius.audit_write_failed", { correlationId, action: "RADIUS_ACCOUNTING_EVENT" }));
    // A bounded serializable retry exhaustion is transient and no accounting
    // event was committed. Return 503 (not an acknowledged 200) so FreeRADIUS /
    // the NAS can retry the same cumulative snapshot. Persisted anomalies and
    // idempotent duplicates remain 200 to avoid retry storms.
    if (result.anomaly === "CONCURRENT_ACCOUNTING_UPDATE") {
      return NextResponse.json({ ok: false, ...result, retryable: true }, {
        status: 503,
        headers: { ...headers, "Retry-After": "2" },
      });
    }
    return NextResponse.json({ ok: true, ...result, correlationId }, { headers });
  } catch (err) {
    // Never log accounting payloads or raw database error messages.
    const e = err as { code?: string; name?: string };
    logEvent("error", "radius", "accounting.failed", { requestId, correlationId, errorCode: e?.code ?? "UNKNOWN", errorName: e?.name ?? "unknown", durationMs: Date.now() - started });
    return NextResponse.json({ ok: false, error: "PROCESSING", message: "Accounting event could not be processed", correlationId }, { status: 500, headers });
  }
}
