// POST /api/aaa/radius/authorize — FreeRADIUS rlm_rest authorize call (FR-RAD-001/002/003).
// Authenticated by the RADIUS_REST_SECRET shared secret (X-RADIUS-SECRET header).
// 200 -> Access-Accept: JSON with control/reply attributes for rlm_rest to copy.
// 401 -> Access-Reject with machine-readable reason.
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { authorizeRadius, verifyRadiusSecret, rateLimit, radiusSecretGate, noteRadiusSecretFailure } from "@/lib/aaa/radius";
import { audit, newCorrelationId } from "@/lib/audit";
import { clientIp } from "@/lib/rate-limit";
import { logEvent } from "@/lib/observability";

function callerIp(req: NextRequest): string {
  return clientIp(req);
}

export async function POST(req: NextRequest) {
  const ip = callerIp(req);
  // Brute-force gate runs BEFORE verification — exhausted callers are refused
  // without ever reaching the secret comparison (adversarial sweep: the old order
  // let 401s hammer the endpoint unthrottled, and XFF rotation bypassed per-IP keys).
  if (!radiusSecretGate(ip).allowed) {
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many failed attempts" }, { status: 429 });
  }
  if (!verifyRadiusSecret(req.headers.get("x-radius-secret"))) {
    noteRadiusSecretFailure(ip);
    return NextResponse.json({ error: "BAD_SHARED_SECRET", message: "Invalid or missing X-RADIUS-SECRET" }, { status: 401 });
  }
  if (!rateLimit(`auth:${ip}`, 6000)) { // 100 auth requests/sec per RADIUS REST caller
    return NextResponse.json({ error: "RATE_LIMITED", message: "Too many auth requests" }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "BAD_JSON", message: "Body must be a JSON object" }, { status: 400 });
  }

  const correlationId = newCorrelationId("mwc-radius-auth");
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
  logEvent("info", "radius", "authorize.request_authenticated", { requestId, correlationId, callerIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16), nasIdentifier, authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP", usernameFingerprint, usernamePresent: Boolean(rawUserName) });
  await audit({
    actor: null, action: "RADIUS_AUTH_REQUEST", entityType: "Radius",
    entityId: correlationId,
    after: {
      correlationId,
      callerIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16),
      nas: nasIdentifier,
      radiusSourceIpFingerprint: body.radiusSourceIp ? createHash("sha256").update(String(body.radiusSourceIp).slice(0, 45)).digest("hex").slice(0, 16) : null,
      authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
      usernamePresent: Boolean(rawUserName), usernameFingerprint,
      callingStationFingerprint: stationFingerprint(body.callingStationId ?? body["Calling-Station-Id"]),
      calledStationIdPresent: Boolean(body.calledStationId ?? body["Called-Station-Id"]),
      passwordPresent: Boolean(body.password ?? body["Cleartext-Password"] ?? body["Password"]),
    },
    source: "radius_rest", correlationId,
  }).catch(() => undefined);

  const decision = await authorizeRadius({
    userName: rawUserName,
    password: String(body.password ?? body["Cleartext-Password"] ?? body["Password"] ?? "").slice(0, 128),
    authMethod: body.authMethod === "CHAP" ? "CHAP" : "PAP",
    nasIdentifier,
    radiusSourceIp: body.radiusSourceIp ? String(body.radiusSourceIp).slice(0, 45) : undefined,
    calledStationId: body.calledStationId ? String(body.calledStationId).slice(0, 64) : undefined,
    callingStationId: body.callingStationId ? String(body.callingStationId).slice(0, 64) : undefined,
  });

  if (!decision.accept) {
    logEvent("warn", "radius", "authorize.rejected", { requestId, correlationId, reasonCode: decision.reason ?? "REJECT", durationMs: undefined });
    // Full forensic detail goes to the audit trail; the HTTP body returns a
    // GENERIC reject so the endpoint cannot be used as a subscriber/voucher
    // status oracle (adversarial sweep: SERVICE_SUSPENDED vs UNKNOWN_USER etc.
    // distinguished live accounts from dead ones, and verified voucher codes).
    await audit({
      actor: null,
      action: "RADIUS_AUTH_REJECT",
      entityType: "Radius",
      entityId: decision.serviceId ?? decision.subscriptionId ?? "-",
      after: { reason: decision.reason ?? "REJECT", nas: String(body.nasIdentifier ?? body["NAS-Identifier"] ?? "unknown-nas").slice(0, 60), radiusSourceIpFingerprint: body.radiusSourceIp ? createHash("sha256").update(String(body.radiusSourceIp).slice(0, 45)).digest("hex").slice(0, 16) : null },
      source: "radius_rest",
      correlationId,
    });
    return NextResponse.json({ error: "REJECT", message: "Access denied" }, { status: 401 });
  }
  logEvent("info", "radius", "authorize.accepted", { requestId, correlationId, sessionTimeout: decision.reply?.["Session-Timeout"] ?? null });
  // rlm_rest parses the 200 body as a flat attribute map; list-qualified names
  // ("control:<attr>", "reply:<attr>") place each value in the right packet list.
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
  }).catch(() => undefined);
  const flat: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(decision.control ?? {})) flat[`control:${k}`] = v;
  for (const [k, v] of Object.entries(decision.reply ?? {})) flat[`reply:${k}`] = v;
  return NextResponse.json(flat);
}
