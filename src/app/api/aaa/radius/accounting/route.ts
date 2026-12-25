// POST /api/aaa/radius/accounting — FreeRADIUS rlm_rest accounting call
// (FR-RAD-004/005/006: Accounting-Start / Interim-Update / Stop; FR-RAD-008/009:
// idempotent, out-of-order tolerant; FR-RAD-011: octets + gigaword counters).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
import { NextRequest, NextResponse } from "next/server";
import { ingestAccounting, verifyRadiusSecret, rateLimit, radiusSecretGate, noteRadiusSecretFailure, type RadiusAccountingPayload } from "@/lib/aaa/radius";
import { clientIp } from "@/lib/rate-limit";
import { audit, newCorrelationId } from "@/lib/audit";
import { createHash } from "node:crypto";
import { logEvent } from "@/lib/observability";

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
  const started = Date.now();
  const correlationId = newCorrelationId("rad-acct");
  const requestId = req.headers.get("x-mwc-trace-id") ?? undefined;
  const ip = clientIp(req);
  logEvent("info", "radius", "accounting.request_received", { requestId, correlationId, callerIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16), contentType: req.headers.get("content-type"), userAgentFingerprint: createHash("sha256").update(req.headers.get("user-agent") ?? "").digest("hex").slice(0, 16) });
  // Brute-force gate BEFORE verification (see authorize route rationale).
  if (!radiusSecretGate(ip).allowed) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many failed attempts" }, { status: 429 });
  }
  if (!verifyRadiusSecret(req.headers.get("x-radius-secret"))) {
    noteRadiusSecretFailure(ip);
    return NextResponse.json({ error: "BAD_SHARED_SECRET", message: "Invalid or missing X-RADIUS-SECRET" }, { status: 401 });
  }
  if (!rateLimit(`acct:${ip}`, 12000)) { // 200 accounting events/sec per RADIUS REST caller
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many accounting requests" }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "BAD_JSON", message: "Body must be a JSON object" }, { status: 400 });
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
    return NextResponse.json({ ok: false, error: "VALIDATION", message: "Unsupported Acct-Status-Type" }, { status: 400 });
  }

  const sessionKey = String(pick(body, "sessionKey", "Acct-Unique-Session-Id", "Acct-Session-Id", "acct-session-id") ?? "");
  const userName = String(pick(body, "userName", "User-Name", "user-name") ?? "");
  const nasIdentifier = String(pick(body, "nasIdentifier", "NAS-Identifier", "nas-identifier") ?? "unknown-nas");
  logEvent("info", "radius", "accounting.payload_parsed", { requestId, correlationId, statusType, nasIdentifier, usernameFingerprint: userName ? createHash("sha256").update(userName).digest("hex").slice(0, 16) : null, sessionFingerprint: sessionKey ? createHash("sha256").update(sessionKey).digest("hex").slice(0, 16) : null, fieldNames: Object.keys(body).sort() });
  const isLifecycleEvent = statusType === "ACCOUNTING_ON" || statusType === "ACCOUNTING_OFF";
  if (!isLifecycleEvent && (!sessionKey || !userName)) {
    return NextResponse.json({ ok: false, error: "VALIDATION", message: "sessionKey and userName are required" }, { status: 400 });
  }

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
    return NextResponse.json({ processed: false, anomaly: "COUNTER_INVALID" }, { status: 400 });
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
  };

  try {
    const result = await ingestAccounting(payload);
    logEvent(result.processed ? "info" : "warn", "radius", "accounting.processed", { requestId, correlationId, statusType, nasIdentifier, processed: result.processed, anomaly: result.anomaly ?? null, sessionId: result.sessionId ?? null, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "RADIUS_ACCOUNTING_EVENT",
      entityType: "RadiusSession",
      entityId: sessionKey ? `RADIUS-SESSION:${createHash("sha256").update(sessionKey).digest("hex").slice(0, 20)}` : `NAS:${nasIdentifier}`,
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
    }).catch(() => undefined);
    // A bounded serializable retry exhaustion is transient and no accounting
    // event was committed. Return 503 (not an acknowledged 200) so FreeRADIUS /
    // the NAS can retry the same cumulative snapshot. Persisted anomalies and
    // idempotent duplicates remain 200 to avoid retry storms.
    if (result.anomaly === "CONCURRENT_ACCOUNTING_UPDATE") {
      return NextResponse.json({ ok: false, ...result, retryable: true }, {
        status: 503,
        headers: { "Retry-After": "2" },
      });
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    // PII redaction: log only the error class, never the payload (usernames, framed IPs)
    // into server logs (adversarial sweep finding).
    const e = err as { code?: string; name?: string };
    logEvent("error", "radius", "accounting.failed", { requestId, correlationId, errorCode: e?.code ?? "UNKNOWN", errorName: e?.name ?? "unknown", durationMs: Date.now() - started });
    console.error("[radius-accounting] processing failure", e?.code ?? "UNKNOWN", e?.name ?? "unknown");
    return NextResponse.json({ ok: false, error: "PROCESSING", message: "Accounting event could not be processed" }, { status: 500 });
  }
}
