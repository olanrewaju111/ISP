// POST /api/hotspot/connect — PUBLIC voucher connect for the captive portal.
//
// This is the unauthenticated endpoint hotspot visitors hit with the code they
// bought from an agent. Business rules stay in the engine (redeemVoucher —
// BR-012 sold-before-redeemed, BR-015 single redemption, FR-VCH-011 expiry);
// this route adds the public-surface hygiene:
//   - fixed-window rate limits: shared-egress IP safety ceiling, per-device flood
//    ceiling and failure-only per-voucher buckets (memory store in the lab,
//    Redis counters in production);
//   - strict shape validation before any DB read (codes are 12-hex HFXV-…);
//   - lifecycle outcomes are explained messages, never raw 500s.
import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac } from "@/lib/hotspot";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import {
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
} from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { audit, newCorrelationId } from "@/lib/audit";
import { isLogEnabled } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  const suppliedTraceId = req.headers.get("x-mwc-trace-id");
  const correlationId = suppliedTraceId && /^[a-zA-Z0-9-]{8,80}$/.test(suppliedTraceId)
    ? suppliedTraceId : newCorrelationId("mwc-connect");
  const trace = async (stage: string, outcome: "STARTED" | "PASS" | "FAIL", detail: Record<string, unknown> = {}) => {
    if (!isLogEnabled("hotspot")) return;
    await audit({
      actor: null, action: "HOTSPOT_CONNECT_TRACE", entityType: "HotspotConnect",
      entityId: correlationId,
      after: { correlationId, stage, outcome, at: new Date().toISOString(), ...detail },
      source: "captive_portal", correlationId,
    }).catch((error) => console.error("[mwc-hotspot-connect-trace] audit write failed", {
      correlationId, stage, error: error instanceof Error ? error.name : "unknown",
    }));
  };
  const voucherFingerprint = (value: string) => value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : null;
  await trace("REQUEST_RECEIVED", "STARTED", {
    method: req.method, path: req.nextUrl.pathname,
    origin: req.headers.get("origin")?.slice(0, 256) ?? null,
    contentType: req.headers.get("content-type")?.slice(0, 128).split(";")[0] ?? null,
    userAgentFingerprint: createHash("sha256").update(req.headers.get("user-agent") ?? "").digest("hex").slice(0, 16),
  });
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) { await trace("ORIGIN_VALIDATION", "FAIL"); throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403); }
    await trace("ORIGIN_VALIDATION", "PASS");
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") { await trace("CONTENT_TYPE", "FAIL", { contentType }); throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415); }
    const ip = clientIp(req);
    // The public source IP is often a shared Starlink/NAT egress for an entire
    // hotspot cell. Keep a broad IP safety ceiling and enforce the tighter
    // limits per device and per voucher instead of throttling every subscriber
    // behind the same public address.
    await enforceRateLimitStrict(`hotspot-conn:ip:${ip}`, 6000, 60_000);
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        await trace("JSON_BODY", "FAIL", { reason: "body_too_large", maxBytes: 16 * 1024 });
        throw new ApiError("PAYLOAD_TOO_LARGE", "Request body exceeds the 16 KiB limit", 413);
      }
      // Preserve the existing invalid-JSON behavior: malformed/non-object
      // input proceeds as an empty object and fails normal voucher validation.
      await trace("JSON_BODY", "FAIL", { reason: "invalid_json_or_non_object" });
    }
    const code = (str(body.code, 32) ?? "").toUpperCase();
    await trace("REQUEST_PARAMETERS", "PASS", { parameterNames: Object.keys(body).sort().slice(0, 40).map((key) => key.slice(0, 64)), parameterNamesTruncated: Object.keys(body).length > 40, voucherPresent: Boolean(code), voucherFingerprint: voucherFingerprint(code), macPresent: Boolean(body.mac), nasFingerprint: typeof body.nas === "string" && body.nas.trim() ? createHash("sha256").update(body.nas.trim().slice(0, 60).toUpperCase()).digest("hex").slice(0, 16) : null, clientIpPresent: Boolean(body.ip), dstPresent: Boolean(body.dst), dstLength: typeof body.dst === "string" ? body.dst.length : 0, chapIdPresent: Boolean(body.chapIdHex), chapChallengePresent: Boolean(body.chapChallengeHex) });
    const voucherKey = createHash("sha256").update(code).digest("hex");
    const mac = str(body.mac, 40) ?? "";
    const nas = str(body.nas, 60);
    const normalizedMac = normalizeMac(mac);
    const deviceScope = normalizedMac && nas
      ? `nas:${nas.toUpperCase()}:mac:${normalizedMac}`
      : `ip:${ip}`;
    if (normalizedMac && nas) {
      // A per-device ceiling protects the NAS from request floods. Keep it
      // high enough for captive-portal retries on shared public NAT addresses.
      await enforceRateLimitStrict(`hotspot-conn:device:${nas.toUpperCase()}:${normalizedMac}`, 600, 60_000);
    }
    let result: Awaited<ReturnType<typeof connectVoucher>>;
    try {
      result = await connectVoucher({
        code,
        mac,
        ip: str(body.ip, 45),
        nas,
        dst: str(body.dst, 512),
        uamip: str(body.uamip, 45),
        uamport: str(body.uamport, 5),
      });
      await trace("VOUCHER_AND_NAS_VALIDATION", "PASS", { outcome: result.outcome, reconnected: result.reconnected, subscriptionReferenceFingerprint: result.subscriptionReference ? createHash("sha256").update(result.subscriptionReference).digest("hex").slice(0, 16) : null, redirectAdapter: result.redirect.adapter, redirectUrlPresent: Boolean(result.redirect.url) });
    } catch (error) {
      // Count only failed voucher attempts. Never pre-block a valid redemption
      // because someone else exhausted a shared-IP/code bucket; a legitimate
      // holder can still succeed even while failure counters are saturated.
      const status = Number((error as { status?: unknown } | null)?.status);
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:device:${deviceScope}`, 5, 60_000);
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:ip:${ip}`, 300, 60_000);
      }
      await trace("VOUCHER_AND_NAS_VALIDATION", "FAIL", { errorCode: String((error as { code?: unknown } | null)?.code ?? "UNKNOWN").slice(0, 80), httpStatus: Number.isInteger(status) ? status : null, errorName: error instanceof Error ? error.name : "unknown" });
      throw error;
    }

    // A successful voucher connect is also the proof needed to establish the
    // device's private usage-view session. The credential is never returned
    // in JSON and does not replace the NAS/RADIUS login hand-back.
    let portalCredential: HotspotPortalCredential | null = null;
    try {
      portalCredential = await ensureHotspotPortalCredential({
        subscriptionReference: result.subscriptionReference,
        deviceMac: result.device,
        nasCode: nas,
      });
    } catch {
      // Preserve successful network access if the optional usage-view key or
      // its storage is unavailable. The response makes the limitation visible.
      console.error("[hotspot] device portal credential could not be issued");
    }

    const response = ok({
      ...result,
      portalAccessAvailable: Boolean(portalCredential),
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    response.headers.set("X-MWC-Trace-Id", correlationId);
    await trace("RESPONSE_READY", "PASS", { status: 200, outcome: result.outcome, redirectAdapter: result.redirect.adapter, redirectUrlPresent: Boolean(result.redirect.url), portalAccessAvailable: Boolean(portalCredential), responseFields: ["result", "portalAccessAvailable"], cacheControl: "no-store, private" });
    if (portalCredential) {
      response.cookies.set(portalCredential.cookieName, portalCredential.cookieValue, {
        ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
        expires: portalCredential.expiresAt,
        maxAge: Math.max(0, Math.floor((portalCredential.expiresAt.getTime() - Date.now()) / 1000)),
      });
    }
    return response;
  });
}
