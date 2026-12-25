import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ApiError, handle, ok } from "@/lib/api";
import { connectVoucher, normalizeMac } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { audit, newCorrelationId } from "@/lib/audit";
import { isLogEnabled } from "@/lib/observability";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

/**
 * Public RouterOS hand-back endpoint. Trace URL composition and request context
 * without recording voucher/CHAP response secrets or cookies.
 */
export async function POST(req: NextRequest) {
  const suppliedTraceId = req.headers.get("x-mwc-trace-id");
  const correlationId = suppliedTraceId && /^[a-zA-Z0-9-]{8,80}$/.test(suppliedTraceId)
    ? suppliedTraceId : newCorrelationId("mwc-handback");
  const trace = async (stage: string, outcome: "STARTED" | "PASS" | "FAIL", detail: Record<string, unknown> = {}) => {
    if (!isLogEnabled("hotspot")) return;
    await audit({
      actor: null,
      action: "HOTSPOT_MIKROTIK_HANDBACK_TRACE",
      entityType: "HotspotHandback",
      entityId: correlationId,
      after: { correlationId, stage, outcome, at: new Date().toISOString(), ...detail },
      source: "captive_portal",
      correlationId,
    }).catch((error) => {
      console.error("[mwc-hotspot-handback-trace] audit write failed", {
        correlationId, stage, error: error instanceof Error ? error.name : "unknown",
      });
    });
  };

  const safeText = (value: string | null, max = 512) =>
    value === null ? null : value.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, (c) =>
      `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const fingerprintMac = (value: string | null) => value ? createHash("sha256").update(value.toUpperCase()).digest("hex").slice(0, 16) : null;
  const isSensitiveQueryKey = (key: string) =>
    /(password|passwd|secret|token|authorization|cookie|voucher|(^|[_-])code($|[_-])|chap|credential|api.?key|session|email|e-mail|phone|mobile|msisdn|mac(?:address)?|ip(?:address)?|customer.?id|subscriber.?id|transaction.?id|provider.?ref|reference|user.?name|username|calling.?station|called.?station|dst|url|uri|redirect|return.?url|callback.?url|target)/i.test(key);
  const queryDetails = (u: URL) => {
    const entries = [...u.searchParams.entries()];
    return {
      queryParameterNames: [...new Set(entries.map(([key]) => key.slice(0, 64)))].slice(0, 20),
      queryParameterCount: entries.length,
      queryParameters: entries.slice(0, 20).map(([key, value]) => ({
        key: safeText(key, 64),
        value: isSensitiveQueryKey(key) ? "[REDACTED]" : safeText(value, 256),
        valueLength: isSensitiveQueryKey(key) ? null : value.length,
        valueContainsControlChars: isSensitiveQueryKey(key) ? null : /[\u0000-\u001f\u007f]/.test(value),
        valueContainsEncodedNewline: isSensitiveQueryKey(key) ? null : /%0[ad]/i.test(value),
        valueDoubleEncodingMarkerCount: isSensitiveQueryKey(key) ? null : (value.match(/%25/gi) ?? []).length,
      })),
      queryEntriesTruncated: entries.length > 20,
    };
  };
  const describeUrl = (raw: string | null) => {
    if (!raw) return null;
    if (raw.length > 4096) return {
      parseable: false, oversized: true, length: raw.length,
      fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16),
    };
    try {
      const u = new URL(raw);
      return {
        origin: safeText(u.origin, 256),
        pathname: safeText(u.pathname, 256),
        ...queryDetails(u),
        hashPresent: Boolean(u.hash),
        length: raw.length,
        fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16),
        encodedNewlinePresent: /%0[ad]/i.test(raw),
        doubleEncodingMarkerCount: (raw.match(/%25/gi) ?? []).length,
      };
    } catch {
      return { parseable: false, length: raw.length, fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16), encodedNewlinePresent: /%0[ad]/i.test(raw) };
    }
  };
  const urlParts = (raw: string | null) => {
    if (!raw) return null;
    if (raw.length > 4096) return {
      parseable: false, oversized: true, length: raw.length,
      fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16),
    };
    try {
      const u = new URL(raw);
      return {
        origin: u.origin,
        pathname: safeText(u.pathname, 256),
        ...queryDetails(u),
        hashPresent: Boolean(u.hash),
        hasControlChars: /[\u0000-\u001f\u007f]/.test(raw),
        encodedNewlinePresent: /%0[ad]/i.test(raw),
      };
    } catch {
      return { parseable: false, length: raw.length, fingerprint: createHash("sha256").update(raw).digest("hex").slice(0, 16), hasControlChars: /[\u0000-\u001f\u007f]/.test(raw), encodedNewlinePresent: /%0[ad]/i.test(raw) };
    }
  };

  await trace("REQUEST_RECEIVED", "STARTED", {
    method: req.method,
    requestUrl: describeUrl(req.nextUrl.toString()),
    requestPath: safeText(req.nextUrl.pathname, 256),
    origin: safeText(req.headers.get("origin"), 256),
    referer: (() => {
      const value = req.headers.get("referer");
      try { const u = value ? new URL(value) : null; return u ? { origin: safeText(u.origin, 256), pathname: safeText(u.pathname, 256) } : null; }
      catch { return { present: Boolean(value), parseable: false }; }
    })(),
    secFetchSite: safeText(req.headers.get("sec-fetch-site"), 64),
    contentType: safeText(req.headers.get("content-type"), 128),
    userAgentFingerprint: createHash("sha256").update(req.headers.get("user-agent") ?? "").digest("hex").slice(0, 16),
    forwardedForPresent: Boolean(req.headers.get("x-forwarded-for")),
  });

  return handle(async () => {
    if (!isTrustedHotspotOrigin(req)) {
      await trace("ORIGIN_VALIDATION", "FAIL", { origin: safeText(req.headers.get("origin"), 256), secFetchSite: safeText(req.headers.get("sec-fetch-site"), 64) });
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    await trace("ORIGIN_VALIDATION", "PASS");
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      await trace("CONTENT_TYPE", "FAIL", { contentType: safeText(contentType ?? null, 128) });
      throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    }
    const caller = clientIp(req);
    await trace("CLIENT_CONTEXT", "PASS", { callerIpFingerprint: createHash("sha256").update(caller).digest("hex").slice(0, 16) });
    await enforceRateLimitStrict(`mikrotik-chap:ip:${caller}`, 6000, 60_000);

    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        await trace("JSON_BODY", "FAIL", { reason: "body_too_large", maxBytes: 16 * 1024 });
        throw new ApiError("PAYLOAD_TOO_LARGE", "Request body exceeds the 16 KiB limit", 413);
      }
      await trace("JSON_BODY", "FAIL", { reason: "invalid_json_or_non_object" });
      throw new ApiError("BAD_JSON", "Request body must be a JSON object", 400);
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const mac = typeof body.mac === "string" ? body.mac.trim().slice(0, 40) : "";
    const ip = typeof body.ip === "string" ? body.ip.trim().slice(0, 45) : "";
    const nas = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const rawDst = typeof body.dst === "string" ? body.dst : null;
    const dst = rawDst === null ? null : safeBrowsingTarget(rawDst);

    await trace("REQUEST_PARAMETERS", "PASS", {
      parameterNames: Object.keys(body).sort().slice(0, 40).map((key) => safeText(key, 64)),
      parameterNamesTruncated: Object.keys(body).length > 40,
      voucherPresent: Boolean(code),
      voucherFingerprint: code ? createHash("sha256").update(code).digest("hex").slice(0, 16) : null,
      macFingerprint: fingerprintMac(mac || null),
      macValid: Boolean(normalizeMac(mac)),
      clientIpFingerprint: createHash("sha256").update(ip).digest("hex").slice(0, 16),
      clientIpValid: isIP(ip) !== 0,
      nasFingerprint: nas ? createHash("sha256").update(nas.toUpperCase()).digest("hex").slice(0, 16) : null,
      chapIdPresent: Boolean(chapIdHex),
      chapIdLength: chapIdHex.length,
      chapIdFormatValid: /^[0-9a-fA-F]{2}$/.test(chapIdHex),
      chapChallengePresent: Boolean(chapChallengeHex),
      chapChallengeLength: chapChallengeHex.length,
      chapChallengeFormatValid: /^[0-9a-fA-F]{32}$/.test(chapChallengeHex),
      chapChallengeFingerprint: chapChallengeHex ? createHash("sha256").update(chapChallengeHex).digest("hex").slice(0, 16) : null,
      dstRaw: describeUrl(rawDst),
      dstAccepted: Boolean(dst),
      dstRawUrl: describeUrl(rawDst),
      dstAcceptedUrl: describeUrl(dst),
      dstEncoding: rawDst ? {
        percent25Count: (rawDst.match(/%25/gi) ?? []).length,
        encodedAmpersandCount: (rawDst.match(/%26/gi) ?? []).length,
        encodedQuestionCount: (rawDst.match(/%3f/gi) ?? []).length,
        encodedNewlinePresent: /%0[ad]/i.test(rawDst),
        literalControlCharsPresent: /[\u0000-\u001f\u007f]/.test(rawDst),
      } : null,
    });

    if (!/^HFXV-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(code)) {
      await trace("INPUT_VALIDATION", "FAIL", { field: "code", reason: "invalid_voucher_format" });
      throw new ApiError("INVALID_CODE", "Voucher code is invalid", 422);
    }
    const canonicalMac = normalizeMac(mac);
    if (!canonicalMac || isIP(ip) === 0 || !nas) {
      await trace("INPUT_VALIDATION", "FAIL", { field: "nas_context", macValid: Boolean(canonicalMac), ipValid: isIP(ip) !== 0, nasPresent: Boolean(nas) });
      throw new ApiError("MISSING_NAS_CONTEXT", "MikroTik device context is incomplete", 422);
    }
    if (!/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
      await trace("INPUT_VALIDATION", "FAIL", { field: "chap", chapIdLength: chapIdHex.length, challengeLength: chapChallengeHex.length });
      throw new ApiError("INVALID_CHAP_CHALLENGE", "RouterOS CHAP challenge is invalid", 422);
    }

    const voucherKey = createHash("sha256").update(code).digest("hex");
    const deviceKey = createHash("sha256").update(`${nas.toUpperCase()}:${canonicalMac}`).digest("hex");
    await enforceRateLimitStrict(`mikrotik-chap:device:${deviceKey}`, 600, 60_000);

    let verified: Awaited<ReturnType<typeof connectVoucher>>;
    try {
      verified = await connectVoucher({ code, mac: canonicalMac, ip, nas, dst });
      await trace("VOUCHER_AND_NAS_REVALIDATION", "PASS", {
        outcome: verified.outcome,
        reconnected: verified.reconnected,
        subscriptionReferenceFingerprint: verified.subscriptionReference ? createHash("sha256").update(verified.subscriptionReference).digest("hex").slice(0, 16) : null,
        redirectAdapter: verified.redirect.adapter,
        redirectUrl: describeUrl(verified.redirect.url ?? null),
      });
    } catch (error) {
      const status = Number((error as { status?: unknown } | null)?.status);
      await trace("VOUCHER_AND_NAS_REVALIDATION", "FAIL", {
        errorCode: safeText(String((error as { code?: unknown } | null)?.code ?? "UNKNOWN"), 80),
        httpStatus: Number.isInteger(status) ? status : null,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:${voucherKey}:device:${deviceKey}`, 5, 60_000);
        await enforceRateLimitStrict(`mikrotik-chap:voucher-failure:ip:${caller}`, 600, 60_000);
      }
      throw error;
    }
    if (verified.redirect.adapter !== "MIKROTIK" || !verified.redirect.url) {
      await trace("NAS_REDIRECT_VALIDATION", "FAIL", { adapter: verified.redirect.adapter, urlPresent: Boolean(verified.redirect.url) });
      throw new ApiError("MIKROTIK_NAS_NOT_REGISTERED", "Registered MikroTik hotspot was not found", 422);
    }

    const trustedLogin = new URL(verified.redirect.url);
    trustedLogin.pathname = "/login";
    trustedLogin.search = "";
    trustedLogin.hash = "";
    const actionUrl = trustedLogin.toString();
    await trace("ACTION_URL_COMPOSED", "PASS", {
      registeredRedirectUrl: describeUrl(verified.redirect.url),
      actionUrl: urlParts(actionUrl),
      actionUrlParts: urlParts(actionUrl),
      method: "POST",
      formParameters: ["username", "password", "dst", "popup", "login"],
      popupValue: "true",
      dstFormValue: describeUrl(dst),
      usernameIsVoucher: true,
      passwordIsChapResponse: true,
    });

    const password = routerOsChapResponse({ password: code, chapIdHex, chapChallengeHex });
    const responseData = {
      actionUrl,
      username: code,
      password,
      dst: dst ?? "",
      popup: "true",
    };
    await trace("RESPONSE_READY", "PASS", {
      status: 200,
      responseFields: Object.keys(responseData),
      actionUrl: urlParts(actionUrl),
      usernameFingerprint: createHash("sha256").update(code).digest("hex").slice(0, 16),
      passwordReturned: true,
      passwordLogged: false,
      dst: describeUrl(dst),
      popup: "true",
      cacheControl: "no-store, private",
    });
    return ok(responseData, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
  });
}
