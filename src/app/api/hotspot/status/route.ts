// Public captive-portal liveness probe. It returns only a boolean, never
// subscription or customer data. The NAS-provided client IP is matched to a
// recent RADIUS session; the server's own public egress IP is not the client's
// private HotSpot address when Starlink/NAT sits between the client and portal.
import { NextRequest } from "next/server";
import { isIP } from "node:net";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { normalizeMac } from "@/lib/hotspot";
import { remainingMb } from "@/lib/rollover";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { isRadiusSessionFresh } from "@/lib/radius-session-freshness";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

const SESSION_FRESHNESS_MS = 15 * 60_000;
const statusResult = (online: boolean) => ok({ online }, 200, {
  "Cache-Control": "no-store, private",
  "Pragma": "no-cache",
});

export async function GET(req: NextRequest) {
  const response = await handle(async () => {
    const callerIp = clientIp(req);
    // Hotspot clients commonly share one Starlink/NAT egress IP. Apply a
    // broad source ceiling, then the tighter limit to the actual NAS+MAC pair.
    await enforceRateLimit(`hotspot-status:ip:${callerIp}`, 6000, 60_000);

    const mac = normalizeMac(req.nextUrl.searchParams.get("mac"));
    const clientAddress = (req.nextUrl.searchParams.get("ip") ?? "").trim();
    const nasCode = (req.nextUrl.searchParams.get("nas") ?? "").trim().slice(0, 60);
    if (!mac || !isIP(clientAddress) || !nasCode) return statusResult(false);

    const service = await db.service.findUnique({
      where: { networkIdentity: mac },
      select: {
        id: true,
        type: true,
        status: true,
        nasDeviceId: true,
        nasDevice: { select: { id: true, code: true, ipAddress: true } },
        subscriptions: {
          where: { status: { in: ["ACTIVE", "EXPIRED"] } },
          select: {
            id: true,
            status: true,
            activationTime: true,
            expiryTime: true,
            graceUntilAt: true,
            dataAllowanceMb: true,
            dataUsedMb: true,
            rolloverMb: true,
            rolloverUsedMb: true,
            rolloverExpiresAt: true,
          },
        },
      },
    });
    if (
      !service ||
      service.type !== "HOTSPOT" ||
      service.status !== "ACTIVE" ||
      !service.nasDeviceId ||
      !service.nasDevice ||
      service.nasDevice.id !== service.nasDeviceId ||
      (service.nasDevice.code !== nasCode && service.nasDevice.ipAddress !== nasCode)
    ) {
      return statusResult(false);
    }

    await enforceRateLimit(`hotspot-status:device:${service.nasDeviceId}:${mac}`, 60, 60_000);

    const entitlement = selectActiveEntitlement(service.subscriptions).sub;
    if (!entitlement || (entitlement.dataAllowanceMb !== null && remainingMb(entitlement) <= 0)) {
      return statusResult(false);
    }

    const cutoff = new Date(Date.now() - SESSION_FRESHNESS_MS);
    const sessions = await db.radiusSession.findMany({
      where: {
        serviceId: service.id,
        nasDeviceId: service.nasDeviceId,
        status: "ACTIVE",
        framedIp: clientAddress,
        OR: [
          { lastUpdateAt: { gte: cutoff } },
          { lastUpdateAt: null, startedAt: { gte: cutoff } },
        ],
      },
      select: { startedAt: true, lastUpdateAt: true },
      orderBy: { lastUpdateAt: "desc" },
      take: 10,
    });
    const now = Date.now();
    const online = sessions.some((session) =>
      isRadiusSessionFresh(session.lastUpdateAt, session.startedAt, now, SESSION_FRESHNESS_MS),
    );

    // This endpoint intentionally returns no account, plan, balance or history.
    return statusResult(online);
  });
  // Apply to success, validation, throttling and internal-error responses too.
  // This route is a public liveness probe and must never be cached by a proxy.
  response.headers.set("Cache-Control", "no-store, private");
  response.headers.set("Pragma", "no-cache");
  return response;
}
