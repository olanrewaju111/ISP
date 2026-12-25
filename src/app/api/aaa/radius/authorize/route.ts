// POST /api/aaa/radius/authorize — FreeRADIUS rlm_rest authorize call (FR-RAD-001/002/003).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
// 200 -> Access-Accept: JSON with control/reply attributes for rlm_rest to copy.
// 401 -> Access-Reject with machine-readable reason.
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { logEvent } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";
import { authorizeRadius, verifyRadiusSecret, rateLimit, radiusSecretGate, noteRadiusSecretFailure } from "@/lib/aaa/radius";
import { audit, newCorrelationId } from "@/lib/audit";
import { clientIp } from "@/lib/rate-limit";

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
  if (!radiusSecretGate(ip).allowed) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many failed attempts" }, { status: 429, headers });
  }
  if (!verifyRadiusSecret(req.headers.get("x-radius-secret"))) {
    noteRadiusSecretFailure(ip);
    logEvent("warn", "radius", "authorize.transport_rejected", { reason: "BAD_SHARED_SECRET", callerIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16), correlationId });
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
      after: { reason: tooLarge ? "BODY_TOO_LARGE" : "BAD_JSON", callerIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16) },
      source: "radius_rest", correlationId,
    }).catch(() => console.error(JSON.stringify({ event: "RADIUS_AUDIT_WRITE_FAILED", correlationId, action: "RADIUS_AUTH_TRANSPORT_REJECT" })));
    return NextResponse.json({ error: tooLarge ? "BODY_TOO_LARGE" : "BAD_JSON", message: tooLarge ? "Request body exceeds limit" : "Body must be a JSON object" }, { status: tooLarge ? 413 : 400, headers });
  }

  const started = Date.now();
  const requestId = req.headers.get("x-mwc-trace-id") ?? undefined;
  const rawUserName = String(body.userName ?? body["User-Name"] ?? body["user-name"] ?? "").trim().slice(0, 128);
  const nasIdentifier = String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60);
  const stationFingerprint = (value: unknown) => {
    const v = typeof value === "string" ? value.slice(0, 64).trim() : "";
    return v ? createHash("sha256").update(v.toUpperCase()).digest("hex").slice(0, 16) : null;
  };
  const usernameFingerprint = rawUserName
    ? createHash("sha256").update(rawUserName).digest("hex").slice(0, 16)
    : null;
  const callerIpFingerprint = createHash("sha256").update(ip).digest("hex").slice(0, 16);
  logEvent("info", "radius", "authorize.request_authenticated", {
    requestId, correlationId, callerIpFingerprint, nasIdentifier,
    authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
    usernameFingerprint, usernamePresent: Boolean(rawUserName),
  });
  await audit({
    actor: null, action: "RADIUS_AUTH_REQUEST", entityType: "Radius", entityId: correlationId,
    after: {
      correlationId, callerIpFingerprint, nas: nasIdentifier,
      radiusSourceIpFingerprint: body.radiusSourceIp ? createHash("sha256").update(String(body.radiusSourceIp).slice(0, 45)).digest("hex").slice(0, 16) : null,
      authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
      usernamePresent: Boolean(rawUserName), usernameFingerprint,
      callingStationFingerprint: stationFingerprint(body.callingStationId ?? body["Calling-Station-Id"]),
      calledStationIdPresent: Boolean(body.calledStationId ?? body["Called-Station-Id"]),
      passwordPresent: Boolean(body.password ?? body["Cleartext-Password"] ?? body["Password"]),
    },
    source: "radius_rest", correlationId,
  }).catch(() => undefined);

  let decision: Awaited<ReturnType<typeof authorizeRadius>>;
  try {
    decision = await authorizeRadius({
      userName: rawUserName,
      password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
      authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
      nasIdentifier,
      radiusSourceIp: body.radiusSourceIp ? String(body.radiusSourceIp).slice(0, 45) : undefined,
      calledStationId: body.calledStationId ? String(body.calledStationId).slice(0, 64) : undefined,
      callingStationId: body.callingStationId ? String(body.callingStationId).slice(0, 64) : undefined,
      correlationId,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "RADIUS_AUTH_PROCESSING_FAILURE",
      correlationId,
      sourceIp: ip,
      message: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    }));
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
        radiusSourceIpFingerprint: body.radiusSourceIp ? createHash("sha256").update(String(body.radiusSourceIp).slice(0, 45)).digest("hex").slice(0, 16) : null,
      },
      source: "radius_rest",
      correlationId,
    }).catch(() => console.error(JSON.stringify({ event: "RADIUS_AUDIT_WRITE_FAILED", correlationId, action: "RADIUS_AUTH_REJECT" })));
    return NextResponse.json({ error: "REJECT", message: "Access denied" }, { status: 401, headers });
  }

  logEvent("info", "radius", "authorize.accepted", { requestId, correlationId, sessionTimeout: decision.reply?.["Session-Timeout"] ?? null, durationMs: Date.now() - started });
  await audit({
    actor: null,
    action: "RADIUS_AUTH_ACCEPT",
    entityType: "Radius",
    entityId: decision.subscriptionId ?? decision.serviceId ?? "-",
    after: {
      username: String(body.userName ?? body["User-Name"] ?? body["user-name"] ?? "").startsWith("HFXD-")
        ? "HFXD-••••••••••"
        : "masked-subscriber",
      nas: String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60),
      authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
      sessionTimeout: decision.reply?.["Session-Timeout"] ?? null,
    },
    source: "radius_rest",
    correlationId,
  }).catch(() => console.error(JSON.stringify({ event: "RADIUS_AUDIT_WRITE_FAILED", correlationId, action: "RADIUS_AUTH_ACCEPT" })));

  const flat: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(decision.control ?? {})) flat[`control:${k}`] = v;
  for (const [k, v] of Object.entries(decision.reply ?? {})) flat[`reply:${k}`] = v;
  return NextResponse.json(flat, { headers });
}
