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
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-status:${clientIp(req)}`, 60, 60_000);
    const sp = req.nextUrl.searchParams;
    const identity = deviceIdentity(sp.get("mac"), sp.get("ip"));
    const service = await db.service.findUnique({ where: { networkIdentity: identity } });
    if (!service) return ok({ device: identity, online: false, plan: null });

    const sub = await db.subscription.findFirst({
      where: { serviceId: service.id },
      orderBy: { activationTime: "desc" },
      include: { product: { select: { name: true, validityHours: true, validityDays: true } } },
    });
    const online = !!(sub && sub.status === "ACTIVE" && sub.expiryTime && sub.expiryTime > new Date());
    return ok({
      device: identity,
      online,
      plan: sub ? { name: sub.product.name, expiresAt: sub.expiryTime ? sub.expiryTime.toISOString() : null } : null,
    });
  });
}
