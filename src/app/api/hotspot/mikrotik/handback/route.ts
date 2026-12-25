import { NextRequest } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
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
  // The edge proxy accepts only a UUIDv4 flow ID and generates one otherwise.
  // Revalidate here for defense in depth; this value is diagnostic, never auth.
  const suppliedTraceId = req.headers.get("x-mwc-trace-id") ?? "";
  const correlationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTraceId)
    ? suppliedTraceId.toLowerCase()
    : randomUUID();
  const trace = (level: "info" | "warn" | "error", stage: string, data: Record<string, unknown> = {}) => {
    logEvent(level, "hotspot", `mikrotik.handback.${stage}`, { correlationId, ...data });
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
      trace("warn", "content_type_rejected", { contentType: contentType ?? "missing" });
      throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    }
    const caller = clientIp(req);
    // Shared Starlink egress: broad IP ceiling plus isolated device/NAS buckets.
    try {
      await enforceRateLimitStrict(`mikrotik-chap:ip:${caller}`, 6000, 60_000);
    } catch (error) {
      trace("warn", "ip_rate_limited", { errorClass: error instanceof Error ? "Error" : "UnknownError" });
      throw error;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      const tooLarge = error instanceof RequestBodyTooLargeError;
      trace("warn", tooLarge ? "body_too_large" : "body_invalid", { maxBytes: 16 * 1024 });
      throw new ApiError(
        tooLarge ? "PAYLOAD_TOO_LARGE" : "BAD_JSON",
        tooLarge ? "Request body exceeds the 16 KiB limit" : "Request body must be a JSON object",
        tooLarge ? 413 : 400,
      );
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const ip = typeof body.ip === "string" ? body.ip.trim().slice(0, 45) : "";
    const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;

    if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
      trace("warn", "voucher_format_rejected", { voucherPresent: Boolean(code) });
      throw new ApiError("INVALID_CODE", "Voucher code is invalid", 422);
    }
    const canonicalMac = normalizeMac(mac);
    if (!canonicalMac || isIP(ip) === 0 || !nas) {
      trace("warn", "nas_context_rejected", {
        macValid: Boolean(canonicalMac), ipValid: isIP(ip) !== 0, nasPresent: Boolean(nas),
      });
      throw new ApiError("MISSING_NAS_CONTEXT", "MikroTik device context is incomplete", 422);
    }
    if (!/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
      trace("warn", "chap_challenge_rejected", {
        chapIdLength: chapIdHex.length,
        chapIdFormatValid: /^[0-9a-fA-F]{2}$/.test(chapIdHex),
        challengeLength: chapChallengeHex.length,
        challengeFormatValid: /^[0-9a-fA-F]{32}$/.test(chapChallengeHex),
      });
      throw new ApiError("INVALID_CHAP_CHALLENGE", "RouterOS CHAP challenge is invalid", 422);
    }
    trace("info", "request_validated", {
      voucherPresent: Boolean(code),
      nasFingerprint: fingerprintLogValue(nas),
      deviceFingerprint: fingerprintLogValue(`${nas.toUpperCase()}:${canonicalMac}`),
      clientFingerprint: fingerprintLogValue(ip),
      dstPresent: Boolean(dst),
    });

    const voucherKey = createHash("sha256").update(code).digest("hex");
    // Shared-egress and per-device ceilings are deliberately generous; the
    // tighter voucher counters below record failures only, never pre-block a
    // legitimate holder because another client exhausted a shared-IP bucket.
    await enforceRateLimitStrict(`mikrotik-chap:device:${createHash("sha256").update(`${nas.toUpperCase()}:${canonicalMac}`).digest("hex")}`, 600, 60_000);

    // Revalidate voucher, device and registered NAS before trusting the POST
    // destination. The browser cannot nominate an arbitrary router endpoint.
    let verified: Awaited<ReturnType<typeof connectVoucher>>;
    try {
      verified = await connectVoucher({ code, mac: canonicalMac, ip, nas, dst });
      trace("info", "voucher_nas_revalidated", {
        reconnected: verified.reconnected,
        redirectAdapter: verified.redirect.adapter,
        subscriptionReferencePresent: Boolean(verified.subscriptionReference),
      });
    } catch (error) {
      const status = Number((error as { status?: unknown } | null)?.status);
      trace("warn", "voucher_nas_revalidation_failed", {
        httpStatus: Number.isInteger(status) && status >= 400 && status <= 599 ? status : null,
        errorClass: error instanceof Error ? "Error" : "UnknownError",
      });
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:${voucherKey}:device:${createHash("sha256").update(`${nas.toUpperCase()}:${canonicalMac}`).digest("hex")}`, 5, 60_000);
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:ip:${caller}`, 600, 60_000);
      }
      throw error;
    }
    if (verified.redirect.adapter !== "MIKROTIK" || !verified.redirect.url) {
      trace("warn", "redirect_target_rejected", {
        adapter: verified.redirect.adapter,
        urlPresent: Boolean(verified.redirect.url),
      });
      throw new ApiError("MIKROTIK_NAS_NOT_REGISTERED", "Registered MikroTik hotspot was not found", 422);
    }

    const trustedLogin = new URL(verified.redirect.url);
    trustedLogin.pathname = "/login";
    trustedLogin.search = "";
    trustedLogin.hash = "";

    const password = routerOsChapResponse({ password: code, chapIdHex, chapChallengeHex });
    trace("info", "response_ready", {
      actionHostFingerprint: fingerprintLogValue(trustedLogin.host),
      dstPresent: Boolean(dst),
      chapResponseGenerated: Boolean(password),
      durationMs: Date.now() - started,
    });
    return ok({
      actionUrl: trustedLogin.toString(),
      username: code,
      password,
      dst: dst ?? "",
      popup: "true",
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
  });
}
