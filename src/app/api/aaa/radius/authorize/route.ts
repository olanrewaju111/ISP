// POST /api/aaa/radius/authorize — FreeRADIUS rlm_rest authorize call (FR-RAD-001/002/003).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
// 200 -> Access-Accept: JSON with control/reply attributes for rlm_rest to copy.
// 401 -> Access-Reject with machine-readable reason.
import { NextRequest, NextResponse } from "next/server";
import { fingerprintLogValue, logEvent } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";
import { authorizeRadius, parseRadiusAuthMethod, verifyRadiusSecret, rateLimit } from "@/lib/aaa/radius";
import { audit, newCorrelationId } from "@/lib/audit";
import { clientIp } from "@/lib/rate-limit";
import { radiusSecretGate, noteRadiusSecretFailure } from "@/lib/aaa/radius-secret-gate";

function callerIp(req: NextRequest): string {
  return clientIp(req);
}

export async function POST(req: NextRequest) {
  const ip = callerIp(req);
  const correlationId = newCorrelationId("rad-auth");
  const headers = { "X-Correlation-ID": correlationId };

  // Brute-force gate runs BEFORE verification. Transport failures are logged
  // without credentials or subscriber identifiers; the shared-secret gate
  // bounds bad-secret log volume per observed source IP.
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
    logEvent("warn", "radius", "authorize.transport_rejected", { reason: "BAD_SHARED_SECRET", callerIpFingerprint: fingerprintLogValue(ip), correlationId });
    return NextResponse.json({ error: "BAD_SHARED_SECRET", message: "Invalid or missing X-RADIUS-SECRET" }, { status: 401, headers });
  }
  if (!rateLimit(`auth:${ip}`, 6000)) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many auth requests" }, { status: 429, headers });
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonObject(req, 16 * 1024);
  } catch (error) {
    const tooLarge = error instanceof RequestBodyTooLargeError;
    await audit({
      actor: null, action: "RADIUS_AUTH_TRANSPORT_REJECT", entityType: "Radius", entityId: "request",
      after: { reason: tooLarge ? "BODY_TOO_LARGE" : "BAD_JSON", callerIpFingerprint: fingerprintLogValue(ip) },
      source: "radius_rest", correlationId,
    }).catch(() => logEvent("error", "radius", "radius.audit_write_failed", { correlationId, action: "RADIUS_AUTH_TRANSPORT_REJECT" }));
    return NextResponse.json({ error: tooLarge ? "BODY_TOO_LARGE" : "BAD_JSON", message: tooLarge ? "Request body exceeds limit" : "Body must be a JSON object" }, { status: tooLarge ? 413 : 400, headers });
  }

  // FreeRADIUS explicitly classifies the packet from CHAP-Password/Auth-Type
  // before calling REST. Never coerce an absent or malformed method to PAP:
  // that hides a broken NAS/module contract and can create auth-method confusion.
  const authMethod = parseRadiusAuthMethod(body.authMethod);
  if (!authMethod) {
    logEvent("warn", "radius", "authorize.transport_rejected", {
      reason: "INVALID_AUTH_METHOD",
      callerIpFingerprint: fingerprintLogValue(ip),
      authMethodType: typeof authMethod,
    });
    return NextResponse.json(
      { error: "INVALID_AUTH_METHOD", message: "A valid RADIUS authentication method is required" },
      { status: 400, headers },
    );
  }

  const started = Date.now();
  const traceHeader = req.headers.get("x-mwc-trace-id") ?? "";
  const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(traceHeader) ? traceHeader : undefined;
  const rawUserName = String(body.userName ?? body["User-Name"] ?? body["user-name"] ?? "").trim().slice(0, 128);
  const nasIdentifier = String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60);
  const stationFingerprint = (value: unknown) => {
    const v = typeof value === "string" ? value.slice(0, 64).trim() : "";
    return v ? fingerprintLogValue(v.toUpperCase()) : null;
  };
  const usernameFingerprint = rawUserName
    ? fingerprintLogValue(rawUserName)
    : null;
  const callerIpFingerprint = fingerprintLogValue(ip);
  logEvent("info", "radius", "authorize.request_received", {
    requestId, correlationId, callerIpFingerprint, nasIdentifier,
    radiusSourceIpFingerprint: body.radiusSourceIp ? fingerprintLogValue(String(body.radiusSourceIp).slice(0, 45)) : null,
    authMethod: authMethod,
    usernameFingerprint, usernamePresent: Boolean(rawUserName),
    callingStationFingerprint: stationFingerprint(body.callingStationId ?? body["Calling-Station-Id"]),
    calledStationIdPresent: Boolean(body.calledStationId ?? body["Called-Station-Id"]),
    passwordPresent: Boolean(body.password ?? body["Cleartext-Password"] ?? body["Password"]),
  });

  let decision: Awaited<ReturnType<typeof authorizeRadius>>;
  try {
    decision = await authorizeRadius({
      userName: rawUserName,
      password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
      authMethod: authMethod,
      nasIdentifier,
      radiusSourceIp: body.radiusSourceIp ? String(body.radiusSourceIp).slice(0, 45) : undefined,
      calledStationId: body.calledStationId ? String(body.calledStationId).slice(0, 64) : undefined,
      callingStationId: body.callingStationId ? String(body.callingStationId).slice(0, 64) : undefined,
      correlationId,
    });
  } catch (error) {
    const e = error as { code?: string; name?: string };
    logEvent("error", "radius", "authorize.failed", {
      requestId, correlationId, callerIpFingerprint,
      errorCode: e?.code ?? "UNKNOWN", errorName: e?.name ?? "unknown",
      durationMs: Date.now() - started,
    });
    return NextResponse.json({ error: "PROCESSING", message: "Authorization could not be processed" }, { status: 500, headers });
  }

  if (!decision.accept) {
    logEvent("warn", "radius", "authorize.rejected", { requestId, correlationId, reasonCode: decision.reason ?? "REJECT", durationMs: Date.now() - started });
    // Full forensic detail goes to the audit trail; the HTTP body returns a
    // generic reject so this endpoint cannot be used as a subscriber oracle.
    await audit({
      actor: null,
      action: "RADIUS_AUTH_REJECT",
      entityType: "Radius",
      entityId: decision.serviceId ?? decision.subscriptionId ?? "-",
      after: {
        reason: decision.reason ?? "REJECT",
        nas: String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60),
        radiusSourceIpFingerprint: body.radiusSourceIp ? fingerprintLogValue(String(body.radiusSourceIp).slice(0, 45)) : null,
      },
      source: "radius_rest",
      correlationId,
    }).catch(() => logEvent("error", "radius", "radius.audit_write_failed", { correlationId, action: "RADIUS_AUTH_REJECT" }));
    return NextResponse.json({ error: "REJECT", message: "Access denied" }, { status: 401, headers });
  }

  logEvent("info", "radius", "authorize.accepted", { requestId, correlationId, sessionTimeout: decision.reply?.["Session-Timeout"] ?? null, durationMs: Date.now() - started });
  await audit({
    actor: null,
    action: "RADIUS_AUTH_ACCEPT",
    entityType: "Radius",
    entityId: decision.subscriptionId ?? decision.serviceId ?? "-",
    after: {
      username: rawUserName.startsWith("HFXD-")
        ? "HFXD-••••••••••"
        : "masked-subscriber",
      nas: String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60),
      authMethod: authMethod,
      sessionTimeout: decision.reply?.["Session-Timeout"] ?? null,
    },
    source: "radius_rest",
    correlationId,
  }).catch(() => logEvent("error", "radius", "radius.audit_write_failed", { correlationId, action: "RADIUS_AUTH_ACCEPT" }));

  const flat: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(decision.control ?? {})) flat[`control:${k}`] = v;
  for (const [k, v] of Object.entries(decision.reply ?? {})) flat[`reply:${k}`] = v;
  return NextResponse.json(flat, { headers });
}
