import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac, getHotspotAuthMethod, getHotspotHttpsLoginUrl, selectHotspotAuthMethod } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { newCorrelationId } from "@/lib/audit";
import { fingerprintLogValue, logEvent } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

/**
 * Public RouterOS hand-back endpoint. It revalidates the voucher/device/NAS
 * through connectVoucher, then returns a one-challenge CHAP response for the
 * browser to POST to the trusted NAS login endpoint. Cleartext credentials
 * are never put in a redirect URL.
 *
 * IMPORTANT: successful and failed responses use the same { ok, data/error }
 * envelope as the shared client-side API helper expects.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  const suppliedTrace = req.headers.get("x-mwc-trace-id")?.trim() ?? "";
  const validTrace = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTrace);
  const traceId = validTrace ? suppliedTrace.toLowerCase() : newCorrelationId("hsp-handback");
  const requestId = newCorrelationId("hsp-request");
  logEvent("info", "hotspot", "handback.request_received", { traceId, requestId, originPresent: Boolean(req.headers.get("origin")), traceHeaderAccepted: validTrace });
  const response = await handle(async () => {
    if (!isTrustedHotspotOrigin(req)) {
      logEvent("warn", "hotspot", "handback.rejected", { traceId, requestId, stage: "origin", durationMs: Date.now() - started });
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const caller = clientIp(req);
    // Shared Starlink egress: broad IP ceiling plus isolated device/NAS buckets.
    await enforceRateLimitStrict(`mikrotik-chap:ip:${caller}`, 6000, 60_000);

    let body: Record<string, unknown>;
    try {
      // Bound bytes before parsing: Content-Length is advisory, so the shared
      // reader also enforces the cap while streaming chunked request bodies.
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        throw new ApiError("BODY_TOO_LARGE", "Request body exceeds the allowed size", 413);
      }
      throw new ApiError("BAD_JSON", "Request body must be a valid JSON object", 400);
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const ip = typeof body.ip === "string" ? body.ip.trim().slice(0, 45) : "";
    const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;

    if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
      throw new ApiError("INVALID_CODE", "Voucher code is invalid", 422);
    }
    const canonicalMac = normalizeMac(mac);
    if (!canonicalMac || isIP(ip) === 0 || !nas) {
      throw new ApiError("MISSING_NAS_CONTEXT", "MikroTik device context is incomplete", 422);
    }
    let authMethod: "https-pap" | "http-chap";
    try {
      authMethod = selectHotspotAuthMethod({
        policy: getHotspotAuthMethod(),
        chapIdHex,
        chapChallengeHex,
      });
    } catch (error) {
      throw new ApiError("INVALID_CHAP_CHALLENGE", error instanceof Error ? error.message : "RouterOS CHAP challenge is invalid", 422);
    }

    const voucherKey = createHash("sha256").update(code).digest("hex");
    logEvent("info", "hotspot", "handback.context_validated", { traceId, requestId, codeFingerprint: fingerprintLogValue(code), deviceFingerprint: fingerprintLogValue(canonicalMac), nasCode: nas, chapIdPresent: Boolean(chapIdHex), chapChallengePresent: Boolean(chapChallengeHex), destinationPresent: Boolean(dst) });
    // Shared-egress and per-device ceilings are deliberately generous; the
    // tighter voucher counters below record failures only, never pre-block a
    // legitimate holder because another client exhausted a shared-IP bucket.
    await enforceRateLimitStrict(`mikrotik-chap:device:${createHash("sha256").update(`${nas.toUpperCase()}:${canonicalMac}`).digest("hex")}`, 600, 60_000);

    // Revalidate voucher, device and registered NAS before trusting the POST
    // destination. The browser cannot nominate an arbitrary router endpoint.
    let verified: Awaited<ReturnType<typeof connectVoucher>>;
    try {
      verified = await connectVoucher({ code, mac: canonicalMac, ip, nas, dst });
    } catch (error) {
      logEvent("warn", "hotspot", "handback.voucher_revalidation_failed", { traceId, requestId, codeFingerprint: fingerprintLogValue(code), nasCode: nas, errorName: error instanceof Error ? error.name : "UNKNOWN", durationMs: Date.now() - started });
      const status = Number((error as { status?: unknown } | null)?.status);
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:${voucherKey}:device:${createHash("sha256").update(`${nas.toUpperCase()}:${canonicalMac}`).digest("hex")}`, 5, 60_000);
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:ip:${caller}`, 600, 60_000);
      }
      throw error;
    }
    if (verified.redirect.adapter !== "MIKROTIK" || !verified.redirect.url) {
      throw new ApiError("MIKROTIK_NAS_NOT_REGISTERED", "Registered MikroTik hotspot was not found", 422);
    }

    const trustedLogin = authMethod === "https-pap"
      ? new URL(getHotspotHttpsLoginUrl(undefined, new URL(verified.redirect.url!).hostname))
      : (() => {
          const login = new URL(verified.redirect.url!);
          login.pathname = "/login";
          login.search = "";
          login.hash = "";
          return login;
        })();

    const password = authMethod === "https-pap"
      ? code
      : routerOsChapResponse({ password: code, chapIdHex, chapChallengeHex });
    logEvent("info", "hotspot", "handback.prepared", { traceId, requestId, adapter: verified.redirect.adapter, authMethod, actionHost: trustedLogin.hostname, actionPath: trustedLogin.pathname, destinationPresent: Boolean(dst), durationMs: Date.now() - started });
    const response = ok({
      actionUrl: trustedLogin.toString(),
      username: code,
      password,
      authMethod,
      dst: dst ?? "",
      popup: "true",
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    logEvent("info", "hotspot", "handback.response_completed", { traceId, requestId, status: 200, actionHost: trustedLogin.hostname, durationMs: Date.now() - started });
    return response;
  });
  response.headers.set("X-MWC-Trace-Id", traceId);
  return response;
}
