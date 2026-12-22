// GET/POST /api/mobile/subscriptions — subscription purchase (UI-UX §6.6/6.7).
// Customers buy with wallet funds (atomic full debit, FR-WAL-007/008/009); a real
// provider top-up goes through the wallet funding flow first — funding never
// auto-activates a subscription (BR-007, FR-WAL-010).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildNasRedirect } from "@/lib/hotspot";
import { purchaseSubscription, SubError } from "@/lib/subscription";
import { buildServiceSummary } from "@/lib/customer-view";
import { naira } from "@/lib/customer-view";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // Sweep round 3: bounded like every other customer list, with an honest
    // truncation flag (payments/support already disclose their caps).
    const TAKE = 50;
    const subs = await db.subscription.findMany({
      where: { customerAccountId: ctx.account.id },
      include: { product: { select: { name: true, code: true } }, service: { select: { name: true, code: true } } },
      orderBy: { createdAt: "desc" },
      take: TAKE,
    });
    return ok({
      subscriptions: subs.map((s) => ({
        id: s.id, reference: s.reference, product: s.product.name, service: s.service.name,
        status: s.status, autoRenew: s.autoRenew,
        activationTime: s.activationTime?.toISOString() ?? null,
        expiryTime: s.expiryTime?.toISOString() ?? null,
        usedMb: Math.round(s.dataUsedMb), allowanceMb: s.dataAllowanceMb,
        priceNaira: s.priceAtPurchase / 100,
      })),
      truncated: subs.length === TAKE,
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const body = await req.json();
    if (!body.productId || !body.serviceId) throw new ApiError("VALIDATION", "productId and serviceId are required");

    // FR-CUS-010: the target service must belong to the caller
    const owned = await db.service.findFirst({
      where: { id: String(body.serviceId), customerAccountId: ctx.account.id },
      include: { nasDevice: { select: { id: true, code: true, ipAddress: true, hotspotAddress: true, status: true } } },
    });
    if (!owned) throw new ApiError("NOT_FOUND", "Service not found", 404);

    const activationMode = body.activationMode === "SCHEDULED" ? "SCHEDULED" : "NOW";
    let scheduledTime: Date | undefined;
    if (activationMode === "SCHEDULED") {
      if (!body.scheduledActivationTime) throw new ApiError("VALIDATION", "scheduledActivationTime is required for scheduled activation");
      scheduledTime = new Date(String(body.scheduledActivationTime));
      if (Number.isNaN(scheduledTime.getTime())) throw new ApiError("VALIDATION", "scheduledActivationTime is not a valid date");
    }

    const product = await db.product.findUnique({ where: { id: String(body.productId) } });
    if (!product) throw new ApiError("NOT_FOUND", "Product not found", 404);

    const wallet = await db.wallet.findUnique({ where: { customerAccountId: ctx.account.id } });
    const free = product.retailPrice === 0;
    if (!free && (!wallet || wallet.balance < product.retailPrice)) {
      // FR-WAL-008 no partial debits (FR-WAL-009) — the customer must fund first
      throw new ApiError(
        "INSUFFICIENT_FUNDS",
        `Wallet balance ${naira(wallet?.balance ?? 0)} is below the ${naira(product.retailPrice)} plan price. Fund the wallet first (BR-007: funding never auto-activates).`,
        400,
      );
    }

    try {
      const result = await purchaseSubscription({
        serviceId: String(body.serviceId),
        productId: String(body.productId),
        activationMode,
        scheduledActivationTime: scheduledTime,
        autoRenew: Boolean(body.autoRenew),
        source: "WALLET",
        actor: null,
      });
      const summary = await buildServiceSummary(String(body.serviceId));
      const product2 = await db.product.findUnique({ where: { id: String(body.productId) } });
      let portalCredential: HotspotPortalCredential | null = null;
      if (activationMode === "NOW" && owned.type === "HOTSPOT" && owned.networkIdentity && owned.nasDevice?.status === "ONLINE") {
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
        subscription: { id: result.subscriptionId, reference: result.reference, status: result.status },
        // UI-UX 6.7 confirmation payload
        confirmation: {
          product: product2?.name ?? "",
          service: owned.name,
          amountNaira: (product2?.retailPrice ?? 0) / 100,
          purchaseTime: new Date().toISOString(),
          activationTime: activationMode === "SCHEDULED" ? scheduledTime!.toISOString() : new Date().toISOString(),
          expectedValidityDays: product2?.validityDays ?? null,
          expectedValidityHours: product2?.validityHours ?? null,
          autoRenew: Boolean(body.autoRenew),
        },
        service: summary,
        hotspot: activationMode === "NOW" && owned.type === "HOTSPOT" && owned.networkIdentity && owned.nasDevice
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
    } catch (err) {
      if (err instanceof SubError) throw new ApiError(err.code, err.message, err.status ?? 400);
      throw err;
    }
  });
}
