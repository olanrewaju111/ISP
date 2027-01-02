import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { buildNasRedirect, normalizeMac } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import {
  HOTSPOT_RECONNECT_COOKIE,
  HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES,
  decryptReconnectSecret,
  reconnectSecretMatches,
} from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";
import { safeBrowsingTarget } from "@/lib/portal-url";
import { audit, newCorrelationId } from "@/lib/audit";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

/**
 * RouterOS hand-back for a recovered device credential. The bearer secret is
 * HttpOnly and never exposed to JS; only the one-time CHAP response leaves
 * this endpoint. The NAS remains the RADIUS enforcement point.
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const correlationId = newCorrelationId("hsp-reconnect");
    const trace = async (stage: string, outcome: "STARTED" | "PASS" | "FAIL", detail: Record<string, unknown> = {}) => {
      await audit({
        actor: null,
        action: "HOTSPOT_RECONNECT_TRACE",
        entityType: "HotspotReconnectCredential",
        entityId: "masked-credential",
        after: { correlationId, stage, outcome, ...detail },
        source: "captive_portal",
        correlationId,
      }).catch(() => undefined);
    };
    await trace("REQUEST", "STARTED", { origin: req.headers.get("origin") ?? null, secFetchSite: req.headers.get("sec-fetch-site") ?? null });
    if (!isTrustedHotspotOrigin(req)) {
      await trace("ORIGIN", "FAIL", { originPresent: Boolean(req.headers.get("origin")), secFetchSite: req.headers.get("sec-fetch-site") ?? null });
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    const caller = clientIp(req);
    await enforceRateLimitStrict(`hotspot-reconnect-handback:ip:${caller}`, 20, 60_000);

    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    const split = cookie.indexOf(".");
    const username = split > 0 ? cookie.slice(0, split) : "";
    const secret = split > 0 ? cookie.slice(split + 1) : "";
    if (!/^HFXD-[A-F0-9]{32}$/.test(username) || !secret) {
      await trace("COOKIE", "FAIL", { cookiePresent: Boolean(cookie), cookieShapeValid: false });
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is unavailable. Recover access again.", 401);
    }
    await trace("COOKIE", "PASS", { credentialUserName: `${username.slice(0, 9)}••••••••`, secretPresent: true });

    let body: Record<string, unknown>;
    try {
      // Enforce the byte cap while streaming; Content-Length alone is advisory
      // and can be absent on chunked requests.
      body = await readJsonObject(req, 16 * 1024);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        throw new ApiError("BODY_TOO_LARGE", "Request body exceeds the allowed size", 413);
      }
      throw new ApiError("BAD_JSON", "Request body must be a valid JSON object", 400);
    }
    const mac = typeof body.mac === "string" ? normalizeMac(body.mac) : null;
    const nasCode = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;
    if (!mac || !nasCode || !/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
      await trace("CHAP_CONTEXT", "FAIL", { macPresent: Boolean(mac), nasPresent: Boolean(nasCode), chapIdShapeValid: /^[0-9a-fA-F]{2}$/.test(chapIdHex), chapChallengeShapeValid: /^[0-9a-fA-F]{32}$/.test(chapChallengeHex) });
      throw new ApiError("VALIDATION", "Hotspot device or CHAP context is invalid", 400);
    }
    await trace("CHAP_CONTEXT", "PASS", { macMasked: mac.split(":").slice(0, 3).join(":") + "••", nasCode });
    const credential = await db.hotspotReconnectCredential.findUnique({ where: { username } });
    if (!credential) {
      await trace("CREDENTIAL", "FAIL", { credentialFound: false });
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is invalid or expired. Recover access again.", 401);
    }
    // Avoid creating Redis limiter keys for attacker-chosen HFXD usernames.
    await enforceRateLimitStrict(`hotspot-reconnect-handback:credential:${credential.username}`, 20, 60_000);
    const now = new Date();
    if (credential.revokedAt || credential.expiresAt <= now ||
        !reconnectSecretMatches(secret, credential.secretDigest) ||
        credential.deviceMac !== mac) {
      await trace("CREDENTIAL", "FAIL", { credentialFound: Boolean(credential), revoked: Boolean(credential?.revokedAt), expired: Boolean(credential && credential.expiresAt <= now), secretMatches: credential ? reconnectSecretMatches(secret, credential.secretDigest) : false, deviceMatches: Boolean(credential && credential.deviceMac === mac) });
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is invalid or expired. Recover access again.", 401);
    }
    await trace("CREDENTIAL", "PASS", { subscriptionId: credential.subscriptionId, serviceId: credential.serviceId, nasBound: credential.nasDeviceId });

    const nas = await db.nASDevice.findUnique({ where: { code: nasCode } });
    if (!nas || nas.status !== "ONLINE" || nas.id !== credential.nasDeviceId || !nas.hotspotAddress) {
      await trace("NAS", "FAIL", { nasFound: Boolean(nas), nasOnline: Boolean(nas && nas.status === "ONLINE"), nasBound: Boolean(nas && nas.id === credential.nasDeviceId), hotspotAddressPresent: Boolean(nas?.hotspotAddress) });
      throw new ApiError("FORBIDDEN", "This reconnect credential is not valid on this hotspot", 403);
    }
    await trace("NAS", "PASS", { nasCode: nas.code, nasStatus: nas.status, hotspotAddressPresent: true });
    const sub = await db.subscription.findUnique({
      where: { id: credential.subscriptionId },
      include: { service: true, account: { include: { customer: true } } },
    });
    if (!sub || !HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES.includes(sub.source as typeof HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES[number]) || sub.status !== "ACTIVE" ||
        (sub.expiryTime && sub.expiryTime <= now) || sub.serviceId !== credential.serviceId ||
        sub.service.type !== "HOTSPOT" || sub.service.status !== "ACTIVE" ||
        normalizeMac(sub.service.networkIdentity) !== credential.deviceMac ||
        (!sub.service.nasDeviceId || sub.service.nasDeviceId !== nas.id) ||
        sub.account.status !== "ACTIVE" || sub.account.customer.status !== "ACTIVE") {
      await trace("SUBSCRIPTION", "FAIL", { subscriptionFound: Boolean(sub), status: sub?.status ?? null, source: sub?.source ?? null, expired: Boolean(sub?.expiryTime && sub.expiryTime <= now), serviceMatches: Boolean(sub && sub.serviceId === credential.serviceId) });
      throw new ApiError("UNAUTHENTICATED", "The hotspot subscription is no longer active", 401);
    }
    await trace("SUBSCRIPTION", "PASS", { status: sub.status, source: sub.source, expiryTime: sub.expiryTime?.toISOString() ?? null });

    const redirect = buildNasRedirect({ code: username, nasIpAddress: nas.hotspotAddress, dst });
    if (redirect.adapter !== "MIKROTIK" || !redirect.url) {
      await trace("REDIRECT", "FAIL", { hotspotAddress: nas.hotspotAddress });
      throw new ApiError("FORBIDDEN", "Registered MikroTik hotspot address is invalid", 403);
    }
    await trace("REDIRECT", "PASS", { adapter: redirect.adapter, loginHostConfigured: true });
    let password: string;
    try {
      password = decryptReconnectSecret(credential.secretCiphertext, { username: credential.username, subscriptionId: credential.subscriptionId });
    } catch {
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is invalid or expired. Recover access again.", 401);
    }
    if (!reconnectSecretMatches(password, credential.secretDigest)) {
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is invalid or expired. Recover access again.", 401);
    }
    const chapResponse = routerOsChapResponse({ password, chapIdHex, chapChallengeHex });

    // Re-check revocation/expiry atomically immediately before returning a CHAP
    // response. Preserve lastUsedAt: hand-back preparation is not NAS acceptance.
    const stillActive = await db.hotspotReconnectCredential.updateMany({
      where: { id: credential.id, revokedAt: null, expiresAt: { gt: now } },
      data: { lastUsedAt: credential.lastUsedAt },
    });
    if (stillActive.count !== 1) throw new ApiError("UNAUTHENTICATED", "Reconnect session was revoked", 401);

    await trace("CHAP_RESPONSE", "PASS", { actionUrl: redirect.url, popup: true });
    return ok({
      actionUrl: redirect.url,
      username,
      password: chapResponse,
      dst: dst ?? "",
      popup: "true",
    }, 200, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
  });
}
