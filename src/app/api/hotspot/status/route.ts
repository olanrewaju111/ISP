// Public captive-portal probe. A MAC address is observable and spoofable, so
// this endpoint deliberately returns no plan, allowance, usage, or balance
// information. Authenticated customer APIs own all subscriber-specific detail.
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
  });
}
