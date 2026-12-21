import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { buildNasRedirect, normalizeMac } from "@/lib/hotspot";
import { routerOsChapResponse } from "@/lib/hotspot-chap";
import {
  HOTSPOT_RECONNECT_COOKIE,
  decryptReconnectSecret,
  reconnectSecretMatches,
} from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { safeBrowsingTarget } from "@/lib/portal-url";

/**
 * RouterOS hand-back for a recovered device credential. The bearer secret is
 * HttpOnly and never exposed to JS; only the one-time CHAP response leaves
 * this endpoint. The NAS remains the RADIUS enforcement point.
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const caller = clientIp(req);
    await enforceRateLimit(`hotspot-reconnect-handback:ip:${caller}`, 20, 60_000);
    const origin = req.headers.get("origin");
    if (origin && origin !== req.nextUrl.origin) {
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }
    if (req.headers.get("sec-fetch-site") === "cross-site") {
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }

    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    const split = cookie.indexOf(".");
    const username = split > 0 ? cookie.slice(0, split) : "";
    const secret = split > 0 ? cookie.slice(split + 1) : "";
    if (!/^HFXD-[A-F0-9]{32}$/.test(username) || !secret) {
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is unavailable. Recover access again.", 401);
    }

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const mac = typeof body.mac === "string" ? normalizeMac(body.mac) : null;
    const nasCode = typeof body.nas === "string" ? body.nas.trim().slice(0, 60) : "";
    const chapIdHex = typeof body.chapIdHex === "string" ? body.chapIdHex.trim() : "";
    const chapChallengeHex = typeof body.chapChallengeHex === "string" ? body.chapChallengeHex.trim() : "";
    const dst = typeof body.dst === "string" ? safeBrowsingTarget(body.dst) : null;
    if (!mac || !nasCode || !/^[0-9a-fA-F]{2}$/.test(chapIdHex) || !/^[0-9a-fA-F]{32}$/.test(chapChallengeHex)) {
      throw new ApiError("VALIDATION", "Hotspot device or CHAP context is invalid", 400);
    }
    await enforceRateLimit(`hotspot-reconnect-handback:credential:${username}`, 20, 60_000);

    const credential = await db.hotspotReconnectCredential.findUnique({ where: { username } });
    const now = new Date();
    if (!credential || credential.revokedAt || credential.expiresAt <= now ||
        !reconnectSecretMatches(secret, credential.secretDigest) ||
        credential.deviceMac !== mac) {
      throw new ApiError("UNAUTHENTICATED", "Reconnect session is invalid or expired. Recover access again.", 401);
    }

    const nas = await db.nASDevice.findUnique({ where: { code: nasCode } });
    if (!nas || nas.status !== "ONLINE" || nas.id !== credential.nasDeviceId || !nas.hotspotAddress) {
      throw new ApiError("FORBIDDEN", "This reconnect credential is not valid on this hotspot", 403);
    }
    const sub = await db.subscription.findUnique({
      where: { id: credential.subscriptionId },
      include: { service: true, account: { include: { customer: true } } },
    });
    if (!sub || sub.source !== "VOUCHER" || !sub.voucherId || sub.status !== "ACTIVE" ||
        (sub.expiryTime && sub.expiryTime <= now) || sub.serviceId !== credential.serviceId ||
        sub.service.type !== "HOTSPOT" || sub.service.status !== "ACTIVE" ||
        normalizeMac(sub.service.networkIdentity) !== credential.deviceMac ||
        (!sub.service.nasDeviceId || sub.service.nasDeviceId !== nas.id) ||
        sub.account.status !== "ACTIVE" || sub.account.customer.status !== "ACTIVE") {
      throw new ApiError("UNAUTHENTICATED", "The hotspot subscription is no longer active", 401);
    }

    const redirect = buildNasRedirect({ code: username, nasIpAddress: nas.hotspotAddress, dst });
    if (redirect.adapter !== "MIKROTIK" || !redirect.url) {
      throw new ApiError("FORBIDDEN", "Registered MikroTik hotspot address is invalid", 403);
    }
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

    const touched = await db.hotspotReconnectCredential.updateMany({
      where: { id: credential.id, revokedAt: null, expiresAt: { gt: now } },
      data: { lastUsedAt: now },
    });
    if (touched.count !== 1) throw new ApiError("UNAUTHENTICATED", "Reconnect session was revoked", 401);

    return ok({
      actionUrl: redirect.url,
      username,
      password: chapResponse,
      dst: dst ?? "",
      popup: "true",
    }, 200, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
  });
}
