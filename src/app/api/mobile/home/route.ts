// GET /api/mobile/home — customer home screen aggregate (UI-UX §6.4):
// greeting, wallet balance, active services/subscriptions, usage summary,
// expiring subscriptions, scheduled activations, promotions, notifications.
// A service selector is provided when the customer has multiple services (UI-UX 6.4).
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { buildServiceSummary } from "@/lib/customer-view";
import { ensureHotspotPortalCredential, type HotspotPortalCredential } from "@/lib/hotspot-portal";
import { HOTSPOT_RECONNECT_COOKIE_OPTIONS } from "@/lib/hotspot-credentials";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const now = new Date();
    const inSevenDays = new Date(now.getTime() + 7 * 864e5);

    const [services, entitlements, notifications] = await Promise.all([
      db.service.findMany({
        where: { customerAccountId: ctx.account.id },
        include: { nasDevice: { select: { id: true, code: true, ipAddress: true, hotspotAddress: true, status: true } } },
        orderBy: { createdAt: "asc" },
        take: 100,
      }),
      db.promotionalEntitlement.findMany({
        where: { customerAccountId: ctx.account.id },
        include: { promotion: { select: { name: true, code: true } } },
        orderBy: { grantedAt: "desc" },
        take: 100, // sweep round 3: bounded like every other customer-facing list
      }),
      db.notification.findMany({
        where: { customerAccountId: ctx.account.id },
        orderBy: { createdAt: "desc" },
        take: 10,
      }),
    ]);

    const summaries = await Promise.all(services.map((s) => buildServiceSummary(s.id)));
    let reconnectCredential: HotspotPortalCredential | null = null;
    type EnrichedServiceSummary = (typeof summaries)[number] & { hotspotReconnect?: { mac: string; nas: string; loginUrl: string } | null };
    const enrichedSummaries: EnrichedServiceSummary[] = [];
    for (let index = 0; index < summaries.length; index += 1) {
      const summary = summaries[index];
      const service = services[index];
      if (summary.type !== "HOTSPOT" || !summary.networkIdentity || !service.nasDevice || service.nasDevice.status !== "ONLINE") {
        enrichedSummaries.push(summary);
        continue;
      }
      const activeReference = summary.activeSubscription?.reference ?? null;
      if (!activeReference) {
        enrichedSummaries.push(summary);
        continue;
      }
      try {
        if (!reconnectCredential) {
          reconnectCredential = await ensureHotspotPortalCredential({
            subscriptionReference: activeReference,
            deviceMac: summary.networkIdentity,
            nasCode: service.nasDevice.code,
          });
        }
      } catch {
        reconnectCredential = null;
      }
      const dst = encodeURIComponent("http://www.gstatic.com/generate_204");
      const loginUrl = service.nasDevice.hotspotAddress
        ? `http://${service.nasDevice.hotspotAddress.replace(/\/$/, "")}/login?popup=true&dst=${dst}`
        : null;
      enrichedSummaries.push({
        ...summary,
        hotspotReconnect: loginUrl
          ? { mac: summary.networkIdentity, nas: service.nasDevice.code, loginUrl }
          : null,
      });
    }
    const wallet = await db.wallet.findUnique({ where: { customerAccountId: ctx.account.id } });

    const activeSubs = enrichedSummaries.map((s) => s.activeSubscription).filter(Boolean);
    const expiring = activeSubs.filter((s) => s!.expiryTime && s!.expiryTime <= inSevenDays.toISOString());
    const scheduled = enrichedSummaries.flatMap((s) => (s.scheduledSubscription ? [{ service: s.name, ...s.scheduledSubscription }] : []));

    const response = ok({
      greeting: `Hello ${ctx.account.customer.name.split(" ")[0]}`,
      customer: { name: ctx.account.customer.name, code: ctx.account.customer.code, accountNumber: ctx.account.accountNumber, email: ctx.account.customer.email, contactVerified: ctx.portalUser.contactVerified },
      wallet: {
        // UI-UX 6.8: monetary funds are clearly separate from data allowance
        balanceNaira: (wallet?.balance ?? 0) / 100,
        currency: "NGN",
        status: wallet?.status ?? "MISSING",
      },
      services: enrichedSummaries,
      serviceSelectorRequired: summaries.length > 1,
      activeSubscriptionCount: activeSubs.length,
      expiringSubscriptions: expiring.map((s) => ({ reference: s!.reference, product: s!.product, expiryTime: s!.expiryTime, daysRemaining: s!.daysRemaining })),
      scheduledActivations: scheduled,
      usageTotalMb: activeSubs.reduce((acc, s) => acc + s!.usedMb, 0),
      promotions: entitlements.map((e) => ({
        id: e.id, promotion: e.promotion?.name ?? "Promotion", benefit: e.entitlementType,
        dataMb: e.dataMbGranted, dataMbUsed: e.dataMbUsed, expiresAt: e.expiresAt?.toISOString() ?? null, status: e.status,
        // UI-UX 6.12: promotional balances visually distinct from paid entitlements
        isPromotional: true,
      })),
      notifications: notifications.map((n) => ({
        id: n.id, title: n.title, body: n.body, createdAt: n.createdAt.toISOString(), readAt: n.readAt?.toISOString() ?? null,
      })),
    });
    if (reconnectCredential) {
      response.cookies.set(reconnectCredential.cookieName, reconnectCredential.cookieValue, {
        ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
        expires: reconnectCredential.expiresAt,
        maxAge: Math.max(0, Math.floor((reconnectCredential.expiresAt.getTime() - Date.now()) / 1000)),
      });
    }
    return response;
  });
}
