// POST /api/aaa/radius/authorize — FreeRADIUS rlm_rest authorize call (FR-RAD-001/002/003).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
// 200 -> Access-Accept: JSON with control/reply attributes for rlm_rest to copy.
// 401 -> Access-Reject with machine-readable reason.
import { NextRequest, NextResponse } from "next/server";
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
    console.warn(JSON.stringify({ event: "RADIUS_AUTH_TRANSPORT_REJECT", reason: "BAD_SHARED_SECRET", sourceIp: ip, correlationId }));
    return NextResponse.json({ error: "BAD_SHARED_SECRET", message: "Invalid or missing X-RADIUS-SECRET" }, { status: 401, headers });
  }
  if (!rateLimit(`auth:${ip}`, 6000)) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many auth requests" }, { status: 429, headers });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    await audit({
      actor: null, action: "RADIUS_AUTH_TRANSPORT_REJECT", entityType: "Radius", entityId: "request",
      after: { reason: "BAD_JSON", sourceIp: ip }, source: "radius_rest", correlationId,
    }).catch(() => console.error(JSON.stringify({ event: "RADIUS_AUDIT_WRITE_FAILED", correlationId, action: "RADIUS_AUTH_TRANSPORT_REJECT" })));
    return NextResponse.json({ error: "BAD_JSON", message: "Body must be a JSON object" }, { status: 400, headers });
  }

  let decision: Awaited<ReturnType<typeof authorizeRadius>>;
  try {
    decision = await authorizeRadius({
      userName: String(body.userName ?? body["User-Name"] ?? body["user-name"] ?? "").trim().slice(0, 128),
      password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
      authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
      nasIdentifier: String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60),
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
        radiusSourceIp: String(body.radiusSourceIp ?? "").slice(0, 45),
      },
      source: "radius_rest",
      correlationId,
    }).catch(() => console.error(JSON.stringify({ event: "RADIUS_AUDIT_WRITE_FAILED", correlationId, action: "RADIUS_AUTH_REJECT" })));
    return NextResponse.json({ error: "REJECT", message: "Access denied" }, { status: 401, headers });
  }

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
