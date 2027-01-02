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
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";
import { connectVoucher, getHotspotAuthMethod, getHotspotHttpsLoginUrl, selectHotspotAuthMethod } from "@/lib/hotspot";
import { db } from "@/lib/db";
import { normalizeHotspotClientMac } from "@/lib/hotspot-mac";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import {
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
} from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { newCorrelationId } from "@/lib/audit";
import { fingerprintLogValue, logEvent } from "@/lib/observability";

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  const suppliedTrace = req.headers.get("x-mwc-trace-id")?.trim() ?? "";
  const validTrace = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTrace);
  const traceId = validTrace ? suppliedTrace.toLowerCase() : newCorrelationId("hsp-connect");
  const requestId = newCorrelationId("hsp-request");
  logEvent("info", "hotspot", "voucher.submission_received", { traceId, requestId, originPresent: Boolean(req.headers.get("origin")), traceHeaderAccepted: validTrace });
  const response = await handle(async () => {
    if (!isTrustedHotspotOrigin(req)) {
      logEvent("warn", "hotspot", "voucher.submission_rejected", { traceId, requestId, stage: "origin", durationMs: Date.now() - started });
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const ip = clientIp(req);
    // The public source IP is often a shared Starlink/NAT egress for an entire
    // hotspot cell. Keep a broad IP safety ceiling and enforce the tighter
    // limits per device and per voucher instead of throttling every subscriber
    // behind the same public address.
    await enforceRateLimitStrict(`hotspot-conn:ip:${ip}`, 6000, 60_000);
    let body: Record<string, unknown>;
    try {
      // Voucher submissions contain only small scalar fields. Enforce the cap
      // while streaming as well as checking Content-Length in the shared reader.
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        throw new ApiError("BODY_TOO_LARGE", "Request body exceeds the allowed size", 413);
      }
      throw new ApiError("BAD_JSON", "Request body must be a valid JSON object", 400);
    }
    const code = (str(body.code, 32) ?? "").toUpperCase();
    const voucherKey = createHash("sha256").update(code).digest("hex");
    const mac = str(body.mac, 40) ?? "";
    const nas = str(body.nas, 60);
    const normalizedMac = normalizeHotspotClientMac(mac);
    logEvent("info", "hotspot", "voucher.context_received", { traceId, requestId, codePresent: Boolean(code), codeFingerprint: fingerprintLogValue(code), deviceFingerprint: normalizedMac ? fingerprintLogValue(normalizedMac) : null, nasCode: nas, clientIpFingerprint: fingerprintLogValue(ip), destinationPresent: Boolean(body.dst), destinationLength: typeof body.dst === "string" ? body.dst.length : 0 });
    if (!normalizedMac) {
      throw new ApiError("MISSING_DEVICE_MAC", "We couldn't identify your device. Reconnect to the myWorldConnect Wi-Fi network and reopen the hotspot page.", 422);
    }
    const deviceScope = nas
      ? `nas:${nas.toUpperCase()}:mac:${normalizedMac}`
      : `mac:${normalizedMac}`;
    if (normalizedMac && nas) {
      // A per-device ceiling protects the NAS from request floods. Keep it
      // high enough for captive-portal retries on shared public NAT addresses.
      await enforceRateLimitStrict(`hotspot-conn:device:${nas.toUpperCase()}:${normalizedMac}`, 600, 60_000);
    }
    // Validate the selected login method and its trusted NAS endpoint BEFORE
    // connectVoucher can redeem the voucher. A bad/missing CHAP challenge or
    // misconfigured HTTPS endpoint must never consume a sale.
    let authMethod: "https-pap" | "http-chap";
    try {
      authMethod = selectHotspotAuthMethod({
        policy: getHotspotAuthMethod(),
        chapIdHex: str(body.chapIdHex, 2),
        chapChallengeHex: str(body.chapChallengeHex, 32),
      });
      if (authMethod === "https-pap") {
        const nasDevice = await db.nASDevice.findFirst({
          where: { OR: [{ code: nas ?? "" }, { ipAddress: nas ?? "" }] },
          select: { vendor: true, status: true, hotspotAddress: true },
        });
        if (!nasDevice || nasDevice.vendor !== "MIKROTIK" || nasDevice.status !== "ONLINE" || !nasDevice.hotspotAddress) {
          throw new Error("Selected NAS has no registered HTTPS hotspot endpoint");
        }
        getHotspotHttpsLoginUrl(undefined, nasDevice.hotspotAddress.replace(/:[0-9]+$/, ""));
      }
    } catch (error) {
      logEvent("warn", "hotspot", "voucher.authentication_preflight_rejected", {
        traceId, requestId, nasCode: nas, authMethod: "policy-selected",
        errorName: error instanceof Error ? error.name : "UNKNOWN",
      });
      throw new ApiError("HOTSPOT_AUTH_CONFIGURATION", "This hotspot cannot securely prepare its login. Please reconnect or contact support; your voucher has not been used.", 422);
    }

    let result: Awaited<ReturnType<typeof connectVoucher>>;
    try {
      result = await connectVoucher({
        code,
        mac: normalizedMac,
        ip: str(body.ip, 45),
        nas,
        dst: str(body.dst, 512),
        uamip: str(body.uamip, 45),
        uamport: str(body.uamport, 5),
      });
    } catch (error) {
      logEvent("warn", "hotspot", "voucher.redemption_failed", { traceId, requestId, codeFingerprint: fingerprintLogValue(code), deviceFingerprint: fingerprintLogValue(normalizedMac), nasCode: nas, errorName: error instanceof Error ? error.name : "UNKNOWN", durationMs: Date.now() - started });
      // Count only failed voucher attempts. Never pre-block a valid redemption
      // because someone else exhausted a shared-IP/code bucket; a legitimate
      // holder can still succeed even while failure counters are saturated.
      const status = Number((error as { status?: unknown } | null)?.status);
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:device:${deviceScope}`, 5, 60_000);
        await enforceRateLimitStrict(`hotspot-conn:voucher-failure:${voucherKey}:ip:${ip}`, 300, 60_000);
      }
      throw error;
    }

    logEvent("info", "hotspot", "voucher.redemption_succeeded", { traceId, requestId, outcome: result.outcome, subscriptionFingerprint: result.subscriptionReference ? fingerprintLogValue(result.subscriptionReference) : null, deviceFingerprint: fingerprintLogValue(result.device), nasCode: nas, redirectAdapter: result.redirect.adapter, redirectPresent: Boolean(result.redirect.url), durationMs: Date.now() - started });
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
    if (portalCredential) {
      response.cookies.set(portalCredential.cookieName, portalCredential.cookieValue, {
        ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
        expires: portalCredential.expiresAt,
        maxAge: Math.max(0, Math.floor((portalCredential.expiresAt.getTime() - Date.now()) / 1000)),
      });
    }
    logEvent("info", "hotspot", "voucher.response_completed", { traceId, requestId, status: 200, portalAccessAvailable: Boolean(portalCredential), durationMs: Date.now() - started });
    return response;
  });
  response.headers.set("X-MWC-Trace-Id", traceId);
  return response;
}
