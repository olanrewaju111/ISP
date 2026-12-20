// Public captive-portal probe. A MAC address is observable and spoofable,
// so this endpoint returns only a boolean and requires a fresh RADIUS session
// matching both the NAS-observed MAC and the caller's actual source IP.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { normalizeMac } from "@/lib/hotspot";
import { remainingMb } from "@/lib/rollover";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

const SESSION_FRESHNESS_MS = 15 * 60_000;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const sourceIp = clientIp(req);
    await enforceRateLimit(`hotspot-status:${sourceIp}`, 60, 60_000);
    const mac = normalizeMac(req.nextUrl.searchParams.get("mac"));
    if (!mac || !sourceIp || sourceIp === "unknown") return ok({ online: false });

    const service = await db.service.findUnique({
      where: { networkIdentity: mac },
      select: { id: true, type: true, status: true, subscriptions: true },
    });
    if (!service || service.type !== "HOTSPOT" || service.status !== "ACTIVE") {
      return ok({ online: false });
    }

    const entitlement = selectActiveEntitlement(service.subscriptions).sub;
    if (!entitlement || (entitlement.dataAllowanceMb !== null && remainingMb(entitlement) <= 0)) {
      return ok({ online: false });
    }

    const sessions = await db.radiusSession.findMany({
      where: { serviceId: service.id, status: "ACTIVE", framedIp: sourceIp },
      select: { callingStationId: true, startedAt: true, lastUpdateAt: true },
      orderBy: { lastUpdateAt: "desc" },
      take: 10,
    });
    const now = Date.now();
    const online = sessions.some((session) => {
      const stationMac = normalizeMac(session.callingStationId);
      const lastSeen = (session.lastUpdateAt ?? session.startedAt).getTime();
      return stationMac === mac && now - lastSeen <= SESSION_FRESHNESS_MS;
    });

    // Never echo the caller-supplied MAC/IP or subscriber attributes.
    return ok({ online });
  });
}
