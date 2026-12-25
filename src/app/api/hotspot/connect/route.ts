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
import { createHash, randomUUID } from "node:crypto";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac } from "@/lib/hotspot";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import {
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
} from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { fingerprintLogValue, logEvent } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  // The edge proxy preserves only a UUIDv4 flow ID and generates one otherwise.
  // Revalidate at the route boundary; this identifier is diagnostic, never auth.
  const suppliedTraceId = req.headers.get("x-mwc-trace-id") ?? "";
  const correlationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTraceId)
    ? suppliedTraceId.toLowerCase()
    : randomUUID();
  const trace = (level: "info" | "warn" | "error", stage: string, data: Record<string, unknown> = {}) => {
    logEvent(level, "hotspot", `voucher.connect.${stage}`, { correlationId, ...data });
  };
  trace("info", "request_received", {
    method: req.method,
    contentType: req.headers.get("content-type") ? "present" : "missing",
  });
  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) {
      trace("warn", "origin_rejected");
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      trace("warn", "content_type_rejected", { contentType: contentType ? "other" : "missing" });
      throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    }
    const ip = clientIp(req);
    // The public source IP is often a shared Starlink/NAT egress for an entire
    // hotspot cell. Keep a broad IP safety ceiling and enforce the tighter
    // limits per device and per voucher instead of throttling every subscriber
    // behind the same public address.
    try {
      await enforceRateLimitStrict(`hotspot-conn:ip:${ip}`, 6000, 60_000);
    } catch (error) {
      trace("warn", "ip_rate_limited", { errorClass: error instanceof Error ? "Error" : "UnknownError" });
      throw error;
    }
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        trace("warn", "body_too_large", { maxBytes: 16 * 1024 });
        throw new ApiError("PAYLOAD_TOO_LARGE", "Request body exceeds the 16 KiB limit", 413);
      }
      // Preserve the existing behavior for malformed/non-object input: it
      // becomes an empty object and fails normal voucher validation.
      trace("warn", "body_invalid");
    }
    const code = (str(body.code, 32) ?? "").toUpperCase();
    const voucherKey = createHash("sha256").update(code).digest("hex");
    const mac = str(body.mac, 40) ?? "";
    const nas = str(body.nas, 60);
    const normalizedMac = normalizeMac(mac);
    trace("info", "request_validated", {
      voucherPresent: Boolean(code),
      flowSubjectFingerprint: fingerprintLogValue(code),
      nasFingerprint: nas ? fingerprintLogValue(nas.toUpperCase()) : null,
      deviceFingerprint: normalizedMac && nas ? fingerprintLogValue(`${nas.toUpperCase()}:${normalizedMac}`) : null,
      clientFingerprint: fingerprintLogValue(ip),
      macValid: Boolean(normalizedMac),
      dstPresent: Boolean(body.dst),
    });
    const deviceScope = normalizedMac && nas
      ? `nas:${nas.toUpperCase()}:mac:${normalizedMac}`
      : `ip:${ip}`;
    if (normalizedMac && nas) {
      // A per-device ceiling protects the NAS from request floods. Keep it
      // high enough for captive-portal retries on shared public NAT addresses.
      try {
        await enforceRateLimitStrict(`hotspot-conn:device:${nas.toUpperCase()}:${normalizedMac}`, 600, 60_000);
      } catch (error) {
        trace("warn", "device_rate_limited", { deviceFingerprint: fingerprintLogValue(`${nas.toUpperCase()}:${normalizedMac}`), errorClass: error instanceof Error ? "Error" : "UnknownError" });
        throw error;
      }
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
      trace("info", "voucher_nas_validated", {
        reconnected: result.reconnected,
        redirectAdapter: result.redirect.adapter,
        redirectUrlPresent: Boolean(result.redirect.url),
        subscriptionReferencePresent: Boolean(result.subscriptionReference),
      });
    } catch (error) {
      // Count only failed voucher attempts. Never pre-block a valid redemption
      // because someone else exhausted a shared-IP/code bucket; a legitimate
      // holder can still succeed even while failure counters are saturated.
      const status = Number((error as { status?: unknown } | null)?.status);
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:device:${deviceScope}`, 5, 60_000);
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:ip:${ip}`, 300, 60_000);
      }
      trace("warn", "voucher_nas_validation_failed", {
        httpStatus: Number.isInteger(status) && status >= 400 && status <= 599 ? status : null,
        errorClass: error instanceof Error ? "Error" : "UnknownError",
      });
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
      trace("warn", "portal_credential_issue_failed");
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
    trace("info", "response_ready", {
      portalAccessAvailable: Boolean(portalCredential),
      redirectAdapter: result.redirect.adapter,
      durationMs: Date.now() - started,
    });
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
