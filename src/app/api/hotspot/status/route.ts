<<<<<<< HEAD
// GET /api/hotspot/status?mac=AA:BB:CC:DD:EE:FF[&ip=10.5.50.23] — public,
// device-scoped captive-portal status. Never returns customer PII or another
// device's session. Usage is derived from the subscription counters updated by
// authenticated RADIUS accounting; null allowance means unlimited data.
=======
// Public captive-portal probe. A MAC address is observable and spoofable, so
// this endpoint deliberately returns no plan, allowance, usage, or balance
// information. Authenticated customer APIs own all subscriber-specific detail.
>>>>>>> origin/main
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { deviceIdentity } from "@/lib/hotspot";
import { remainingMb } from "@/lib/rollover";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-status:${clientIp(req)}`, 60, 60_000);
    const sp = req.nextUrl.searchParams;
    const identity = deviceIdentity(sp.get("mac"), sp.get("ip"));
<<<<<<< HEAD
    // MAC/IP query parameters originate in a client-visible redirect and are
    // not proof of device ownership. Bind the lookup to the actual source IP
    // supplied by the trusted reverse proxy AND a currently active RADIUS
    // session for that service. Nginx must overwrite X-Real-IP; the app port
    // must not be directly reachable from untrusted networks.
    const sourceIp = clientIp(req);
    if (sourceIp === "local") {
      return ok({ online: false, plan: null }, 200, { "Cache-Control": "no-store, private" });
    }
    const service = await db.service.findUnique({
      where: { networkIdentity: identity },
      select: { id: true },
    });
    if (!service) return ok({ online: false, plan: null }, 200, { "Cache-Control": "no-store, private" });

    const liveSession = await db.radiusSession.findFirst({
      where: {
        serviceId: service.id,
        status: "ACTIVE",
        framedIp: sourceIp,
      },
      select: { id: true },
    });
    if (!liveSession) {
      return ok({ online: false, plan: null }, 200, { "Cache-Control": "no-store, private" });
    }

    const now = new Date();
    // Prefer a genuinely live subscription. The fallback is only for the
    // expired/inactive message and must never make the device appear online.
    const active = await db.subscription.findFirst({
      where: { serviceId: service.id, status: "ACTIVE", expiryTime: { gt: now } },
      orderBy: { activationTime: "desc" },
      include: { product: { select: { name: true } } },
    });
    const sub = active ?? await db.subscription.findFirst({
      where: { serviceId: service.id },
      orderBy: [{ activationTime: "desc" }, { createdAt: "desc" }],
      include: { product: { select: { name: true } } },
    });

    const online = Boolean(active);
    if (!sub) return ok({ online: false, plan: null }, 200, { "Cache-Control": "no-store, private" });

    const allowanceMb = sub.dataAllowanceMb;
    const paidRemainingMb = allowanceMb === null
      ? null
      : Math.max(0, allowanceMb - sub.dataUsedMb);
    const promoRemainingMb = Math.max(0, sub.promoDataMb - sub.promoDataUsedMb);
    const rolloverRemainingMb = Math.max(0, sub.rolloverMb - sub.rolloverUsedMb);
    const remainingMb = paidRemainingMb === null
      ? null
      : paidRemainingMb + promoRemainingMb + rolloverRemainingMb;

    return ok({
      online,
      plan: {
        name: sub.product.name,
        expiresAt: sub.expiryTime ? sub.expiryTime.toISOString() : null,
        data: {
          unlimited: allowanceMb === null,
          allowanceMb,
          usedMb: Number(sub.dataUsedMb.toFixed(2)),
          promoRemainingMb: Number(promoRemainingMb.toFixed(2)),
          rolloverRemainingMb: Number(rolloverRemainingMb.toFixed(2)),
          remainingMb: remainingMb === null ? null : Number(remainingMb.toFixed(2)),
        },
        speedDownKbps: sub.speedSnapshotDl,
        speedUpKbps: sub.speedSnapshotUl,
      },
    }, 200, { "Cache-Control": "no-store, private", "Pragma": "no-cache" });
=======
    const service = await db.service.findUnique({
      where: { networkIdentity: identity },
      select: { id: true, type: true, status: true, subscriptions: true },
    });
    if (!service || service.type !== "HOTSPOT" || service.status !== "ACTIVE") {
      return ok({ online: false });
    }
    const entitlement = selectActiveEntitlement(service.subscriptions).sub;
    const online = Boolean(entitlement && (
      entitlement.dataAllowanceMb === null || remainingMb(entitlement) > 0
    ));
    // Do not echo the caller-supplied MAC/IP or expose subscriber attributes.
    return ok({ online });
>>>>>>> origin/main
  });
}
