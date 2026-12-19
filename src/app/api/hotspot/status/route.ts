// GET /api/hotspot/status?mac=AA:BB:CC:DD:EE:FF[&ip=10.5.50.23] — PUBLIC device
// session status for the captive portal. Returns whether THIS device's
// walk-in service currently has a live subscription, so a returning visitor
// sees "This device is online — Day Pass 24h, until 8:32 PM" instead of having
// to re-enter a code. Only the device's own plan state is exposed — no
// customer PII, no accounting counters, no other device's data.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { deviceIdentity } from "@/lib/hotspot";
import { remainingMb } from "@/lib/rollover";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-status:${clientIp(req)}`, 60, 60_000);
    const sp = req.nextUrl.searchParams;
    const identity = deviceIdentity(sp.get("mac"), sp.get("ip"));
    const service = await db.service.findUnique({ where: { networkIdentity: identity } });
    if (!service) return ok({ device: identity, online: false, plan: null });

    const now = new Date();
    const include = { product: { select: { name: true, code: true, validityHours: true, validityDays: true } } } as const;
    // Prefer a currently usable subscription over a newer scheduled/expired
    // row. A service can retain historical subscriptions, and ordering only by
    // activationTime can otherwise hide a still-valid entitlement.
    const sub = await db.subscription.findFirst({
      where: {
        serviceId: service.id,
        status: "ACTIVE",
        OR: [{ expiryTime: null }, { expiryTime: { gt: now } }],
      },
      orderBy: [{ activationTime: "desc" }, { createdAt: "desc" }],
      include,
    }) ?? await db.subscription.findFirst({
      where: { serviceId: service.id },
      orderBy: [{ activationTime: "desc" }, { createdAt: "desc" }],
      include,
    });
    const active = Boolean(sub && sub.status === "ACTIVE" && (!sub.expiryTime || sub.expiryTime > now));
    const unlimited = sub?.dataAllowanceMb === null;
    const balanceMb = sub && !unlimited ? remainingMb(sub, now) : null;
    const promoBalanceMb = sub ? Math.max(0, sub.promoDataMb - sub.promoDataUsedMb) : 0;
    const online = Boolean(active && (unlimited || (balanceMb ?? 0) > 0));
    return ok({
      device: identity,
      online,
      plan: sub ? {
        name: sub.product.name,
        code: sub.product.code,
        status: sub.status,
        active,
        expiresAt: sub.expiryTime ? sub.expiryTime.toISOString() : null,
        allowanceMb: sub.dataAllowanceMb,
        usedMb: Math.round(sub.dataUsedMb * 10) / 10,
        remainingMb: balanceMb === null ? null : Math.round(balanceMb * 10) / 10,
        unlimited,
        promoBalanceMb: Math.round(promoBalanceMb * 10) / 10,
        validityHours: sub.product.validityHours,
        validityDays: sub.product.validityDays,
      } : null,
    });
  });
}
