import { NextRequest } from "next/server";
import { ApiError, handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildNasRedirect } from "@/lib/hotspot";
import { ensureHotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";

/**
 * Issue the selected customer device's reconnect cookie only when they
 * explicitly request reconnection. A single cookie cannot safely represent
 * multiple HotSpot services, so issuance is scoped to serviceId.
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const origin = req.headers.get("origin")?.trim() ?? "";
    if (origin) {
      const allowedOrigins = new Set([
        req.nextUrl.origin,
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://localhost:3000",
        process.env.HFX_PUBLIC_BASE_URL?.replace(/\/$/, "") ?? "",
        "http://hotspot.int.myworldconnect.com",
        "http://portal.int.myworldconnect.com",
        "http://gateway.int.myworldconnect.com",
        "https://hotspot.int.myworldconnect.com",
        "https://portal.int.myworldconnect.com",
        "https://gateway.int.myworldconnect.com",
      ].filter(Boolean));
      if (!allowedOrigins.has(origin)) {
        throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
      }
    }
    if (req.headers.get("sec-fetch-site") === "cross-site") {
      throw new ApiError("FORBIDDEN", "Cross-origin request rejected", 403);
    }

    const ip = clientIp(req);
    await enforceRateLimitStrict("customer-hotspot-reconnect:account:" + ctx.account.id, 10, 60_000);
    await enforceRateLimitStrict("customer-hotspot-reconnect:ip:" + ip, 30, 60_000);

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const serviceId = typeof body.serviceId === "string" ? body.serviceId.trim().slice(0, 100) : "";
    if (!serviceId) throw new ApiError("VALIDATION", "Select a HotSpot service to reconnect", 400);

    const service = await db.service.findFirst({
      where: { id: serviceId, customerAccountId: ctx.account.id },
      include: { nasDevice: { select: { id: true, code: true, status: true, hotspotAddress: true } } },
    });
    if (!service) throw new ApiError("NOT_FOUND", "HotSpot service not found", 404);
    if (service.type !== "HOTSPOT" || service.status !== "ACTIVE" || !service.networkIdentity) {
      throw new ApiError("SERVICE_INACTIVE", "This is not an active HotSpot service", 409);
    }
    if (!service.nasDevice || service.nasDevice.status !== "ONLINE" || !service.nasDevice.hotspotAddress) {
      throw new ApiError("NAS_UNAVAILABLE", "The HotSpot router is unavailable. Please try again later.", 503);
    }

    const now = new Date();
    const subscription = await db.subscription.findFirst({
      where: {
        serviceId: service.id,
        customerAccountId: ctx.account.id,
        status: "ACTIVE",
        OR: [{ expiryTime: null }, { expiryTime: { gt: now } }],
      },
      orderBy: [{ activationTime: "desc" }, { createdAt: "desc" }],
      select: { reference: true },
    });
    if (!subscription) {
      throw new ApiError("NO_ACTIVE_SUBSCRIPTION", "This HotSpot service has no active internet plan", 409);
    }

    const credential = await ensureHotspotPortalCredential({
      subscriptionReference: subscription.reference,
      deviceMac: service.networkIdentity,
      nasCode: service.nasDevice.code,
    });
    if (!credential) {
      throw new ApiError("RECONNECT_UNAVAILABLE", "A reconnect credential could not be issued for this service. Contact support.", 409);
    }

    const redirect = buildNasRedirect({
      code: "",
      nasIpAddress: service.nasDevice.hotspotAddress,
      dst: "http://www.gstatic.com/generate_204",
    });
    if (redirect.adapter !== "MIKROTIK" || !redirect.url) {
      throw new ApiError("NAS_UNAVAILABLE", "The registered HotSpot login address is invalid", 503);
    }
    const response = ok({ loginUrl: redirect.url }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    response.cookies.set(credential.cookieName, credential.cookieValue, {
      ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
      expires: credential.expiresAt,
      maxAge: Math.max(0, Math.floor((credential.expiresAt.getTime() - Date.now()) / 1000)),
    });
    return response;
  });
}
