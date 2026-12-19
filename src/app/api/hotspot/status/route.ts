// GET /api/hotspot/status?mac=AA:BB:CC:DD:EE:FF[&ip=10.5.50.23] — public,
// device-scoped captive-portal status. Never returns customer PII or another
// device's session. Usage is derived from the subscription counters updated by
// authenticated RADIUS accounting; null allowance means unlimited data.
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
    const service = await db.service.findUnique({
      where: { networkIdentity: identity },
      select: { id: true },
    });
    if (!service) return ok({ device: identity, online: false, plan: null });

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
    if (!sub) return ok({ device: identity, online: false, plan: null });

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
      device: identity,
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
  });
}
