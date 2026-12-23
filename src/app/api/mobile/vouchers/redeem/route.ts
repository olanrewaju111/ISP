import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildNasRedirect } from "@/lib/hotspot";
import { redeemVoucher, VoucherError } from "@/lib/voucher";
import { audit } from "@/lib/audit";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    await enforceRateLimitStrict(`voucher-redeem-account:${ctx.account.id}`, 10, 60_000);
    await enforceRateLimitStrict(`voucher-redeem-ip:${clientIp(req)}`, 30, 60_000);

    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase().slice(0, 32) : "";
    const serviceId = typeof body.serviceId === "string" ? body.serviceId.trim().slice(0, 100) : "";

    if (!/^HFXV-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
      throw new ApiError("VALIDATION", "Voucher code must use the HFXV-XXXX-XXXX-XXXX format", 400);
    }
    if (!serviceId) throw new ApiError("VALIDATION", "Select a service before redeeming the voucher", 400);

    const owned = await db.service.findFirst({
      where: { id: serviceId, customerAccountId: ctx.account.id },
      select: {
        id: true, name: true, status: true, type: true, networkIdentity: true,
        nasDevice: { select: { id: true, code: true, ipAddress: true, hotspotAddress: true, status: true } },
      },
    });
    if (!owned) throw new ApiError("NOT_FOUND", "Service not found", 404);
    if (owned.status !== "ACTIVE") throw new ApiError("SERVICE_INACTIVE", "The selected service is not active", 409);

    const voucher = await db.voucher.findUnique({
      where: { code },
      select: { id: true, status: true, soldToAccount: true, expiresAt: true },
    });
    if (!voucher) throw new ApiError("NOT_FOUND", "Voucher code not found", 404);
    if (voucher.status !== "SOLD" && voucher.status !== "ASSIGNED") {
      throw new ApiError("NOT_SOLD", "Voucher is not available for customer redemption", 409);
    }
    if (voucher.soldToAccount && voucher.soldToAccount !== ctx.account.id) {
      throw new ApiError("FORBIDDEN", "This voucher was sold to a different customer account", 403);
    }

    try {
      const result = await redeemVoucher({ code, serviceId: owned.id, actor: null, correlationId: `customer-voucher-${ctx.account.id}` });
      await audit({
        actor: null,
        action: "CUSTOMER_VOUCHER_REDEEM",
        entityType: "Subscription",
        entityId: result.subscriptionId,
        after: { accountId: ctx.account.id, serviceId: owned.id, service: owned.name, reference: result.reference, product: result.product },
        source: "customer_portal",
      });
      let portalCredential: HotspotPortalCredential | null = null;
      if (owned.type === "HOTSPOT" && owned.networkIdentity && owned.nasDevice?.status === "ONLINE") {
        try {
          portalCredential = await ensureHotspotPortalCredential({
            subscriptionReference: result.reference,
            deviceMac: owned.networkIdentity,
            nasCode: owned.nasDevice.code,
          });
        } catch {
          portalCredential = null;
        }
      }
      const hotspotRedirect = owned.nasDevice?.hotspotAddress
        ? buildNasRedirect({ code: "", nasIpAddress: owned.nasDevice.hotspotAddress, dst: "http://www.gstatic.com/generate_204" })
        : null;
      const response = ok({
        subscription: { id: result.subscriptionId, reference: result.reference, product: result.product, expiresAt: result.expiresAt },
        service: { id: owned.id, name: owned.name },
        hotspot: owned.type === "HOTSPOT" && owned.networkIdentity && owned.nasDevice
          ? {
              mac: owned.networkIdentity,
              nas: owned.nasDevice.code,
              loginUrl: portalCredential && owned.nasDevice.status === "ONLINE" && owned.networkIdentity && hotspotRedirect?.adapter === "MIKROTIK"
                ? hotspotRedirect.url
                : null,
            }
          : null,
      }, 201);
      if (portalCredential) {
        response.cookies.set(portalCredential.cookieName, portalCredential.cookieValue, {
          ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
          expires: portalCredential.expiresAt,
          maxAge: Math.max(0, Math.floor((portalCredential.expiresAt.getTime() - Date.now()) / 1000)),
        });
      }
      return response;
    } catch (error) {
      if (error instanceof VoucherError) throw new ApiError(error.code, error.message, error.status);
      throw error;
    }
  });
}
