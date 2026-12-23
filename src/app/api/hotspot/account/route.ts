import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { normalizeMac } from "@/lib/hotspot";
import {
  HOTSPOT_RECONNECT_COOKIE,
  HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES,
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
  reconnectSecretMatches,
} from "@/lib/hotspot-credentials";
import { buildServiceSummary } from "@/lib/customer-view";
import { buildServiceDailyUsage } from "@/lib/usage-daily";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { isRadiusSessionFresh } from "@/lib/radius-session-freshness";
import { ensureHotspotPortalCredential } from "@/lib/hotspot-portal";

const SESSION_FRESHNESS_MS = 15 * 60_000;

/**
 * Device-bound customer view for the public captive portal.
 *
 * MAC/NAS query parameters are selectors, never credentials. Subscription and
 * usage data are returned only when the HttpOnly reconnect cookie validates
 * against the stored digest and the credential is still bound to this device,
 * service and NAS. No voucher, reconnect secret or RADIUS session key is ever
 * returned.
 *
 * ?history=1 opts into the bounded accounting rollup. The portal fetches this
 * only when the customer expands Usage history, not on the 60-second status
 * refresh, keeping the hot path inexpensive.
 */
export async function GET(req: NextRequest) {
  const response = await handle(async () => {
    // GET is read-only; browsers enforce same-origin response isolation.
    // Reject cross-site fetches explicitly, but do not compare Origin to
    // req.nextUrl.origin because TLS-terminating reverse proxies can change
    // the internal scheme seen by Next.js.
    if (req.headers.get("sec-fetch-site") === "cross-site") {
      return ok({ authenticated: false, online: false }, 200, {
        "Cache-Control": "no-store, private",
        "Pragma": "no-cache",
      });
    }

    const caller = clientIp(req);
    // A single Starlink/NAT address may represent many subscribers. Keep the
    // IP ceiling broad; per-credential limits below provide the user-level
    // control without throttling an entire hotspot cell.
    await enforceRateLimit(`hotspot-account:ip:${caller}`, 6000, 60_000);

    // Query values are optional selectors for a NAS redirect. The HttpOnly
    // credential is the authority and carries the device/NAS binding, so a
    // customer can also open /hotspot directly from a bookmark.
    const requestedMac = normalizeMac(req.nextUrl.searchParams.get("mac"));
    const nasSelector = (req.nextUrl.searchParams.get("nas") ?? "").trim().slice(0, 60);
    const cookie = req.cookies.get(HOTSPOT_RECONNECT_COOKIE)?.value ?? "";
    let split = cookie.indexOf(".");
    let username = split > 0 ? cookie.slice(0, split) : "";
    let secret = split > 0 ? cookie.slice(split + 1) : "";
    let mintedCredential: Awaited<ReturnType<typeof ensureHotspotPortalCredential>> = null;

    const anonymous = (pendingAccounting = false) => ok({
      authenticated: false,
      online: false,
      ...(pendingAccounting ? { pendingAccounting: true } : {}),
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });

    if (!/^HFXD-[A-F0-9]{32}$/.test(username) || !secret) {
      if (requestedMac && nasSelector) {
        const nas = await db.nASDevice.findFirst({
          where: { OR: [{ code: nasSelector }, { ipAddress: nasSelector }], status: "ONLINE" },
          select: { id: true, code: true },
        });
        if (nas) {
          const candidates = await db.service.findMany({
            where: { type: "HOTSPOT", status: "ACTIVE", nasDeviceId: nas.id },
            select: { id: true, networkIdentity: true, nasDeviceId: true },
            take: 100,
          });
          const service = candidates.find((row) => normalizeMac(row.networkIdentity) === requestedMac);
          if (service) {
            const subscription = await db.subscription.findFirst({
              where: {
                serviceId: service.id,
                status: "ACTIVE",
                source: { in: [...HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES] },
                OR: [{ expiryTime: null }, { expiryTime: { gt: new Date() } }],
              },
              select: { id: true, reference: true },
              orderBy: { activationTime: "desc" },
            });
            if (subscription) {
              const accountingProof = await db.radiusSession.findFirst({
                where: {
                  serviceId: service.id,
                  subscriptionId: subscription.id,
                  nasDeviceId: nas.id,
                  status: { in: ["ACTIVE", "STOPPED", "STALE"] },
                },
                select: { id: true },
              });
              if (accountingProof) {
                mintedCredential = await ensureHotspotPortalCredential({
                  subscriptionReference: subscription.reference,
                  deviceMac: requestedMac,
                  nasCode: nas.code,
                });
                if (mintedCredential) {
                  split = mintedCredential.cookieValue.indexOf(".");
                  username = split > 0 ? mintedCredential.cookieValue.slice(0, split) : "";
                  secret = split > 0 ? mintedCredential.cookieValue.slice(split + 1) : "";
                }
              }
            }
          }
        }
      }
      if (!/^HFXD-[A-F0-9]{32}$/.test(username) || !secret) return anonymous(true);
    }

    await enforceRateLimit(`hotspot-account:credential:${username}`, 30, 60_000);
    const credential = await db.hotspotReconnectCredential.findUnique({ where: { username } });
    const now = new Date();
    if (
      !credential ||
      credential.revokedAt ||
      credential.expiresAt <= now ||
      !reconnectSecretMatches(secret, credential.secretDigest) ||
      !credential.nasDeviceId ||
      (requestedMac && credential.deviceMac !== requestedMac)
    ) {
      return anonymous();
    }
    const mac = credential.deviceMac;
    const historyRequested = req.nextUrl.searchParams.get("history") === "1";
    if (historyRequested) {
      await enforceRateLimit(`hotspot-account-history:ip:${caller}`, 600, 60_000);
      await enforceRateLimit(`hotspot-account-history:credential:${username}`, 6, 60_000);
    }

    const [service, credentialSubscription] = await Promise.all([
      db.service.findUnique({
        where: { id: credential.serviceId },
        include: { nasDevice: { select: { id: true, code: true, ipAddress: true } } },
      }),
      db.subscription.findUnique({
        where: { id: credential.subscriptionId },
        include: { account: { include: { customer: true } } },
      }),
    ]);

    if (
      !service ||
      service.type !== "HOTSPOT" ||
      service.status !== "ACTIVE" ||
      normalizeMac(service.networkIdentity) !== mac ||
      service.nasDeviceId !== credential.nasDeviceId ||
      !service.nasDevice ||
      service.nasDevice.id !== credential.nasDeviceId ||
      (nasSelector && service.nasDevice.code !== nasSelector && service.nasDevice.ipAddress !== nasSelector) ||
      credential.serviceId !== service.id ||
      !credentialSubscription ||
      credentialSubscription.serviceId !== service.id ||
      ["REFUNDED", "CANCELLED", "CANCELED", "TERMINATED"].includes(credentialSubscription.status) ||
      !HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES.includes(credentialSubscription.source as typeof HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES[number]) ||
      credentialSubscription.account.status !== "ACTIVE" ||
      credentialSubscription.account.customer.status !== "ACTIVE"
    ) {
      return anonymous();
    }

    // Voucher connect happens before the NAS has authenticated the client.
    // A cookie alone is therefore not proof that the device actually logged
    // in: require at least one RADIUS accounting session for this exact
    // subscription/service/NAS before exposing subscriber data. This prevents
    // a stolen voucher from minting a cookie for an attacker-chosen MAC and
    // reading the account without a successful NAS authentication.
    const sessions = await db.radiusSession.findMany({
      where: {
        serviceId: service.id,
        subscriptionId: credential.subscriptionId,
        nasDeviceId: credential.nasDeviceId,
        status: { in: ["ACTIVE", "STOPPED", "STALE"] },
      },
      select: { status: true, startedAt: true, lastUpdateAt: true },
      orderBy: { startedAt: "desc" },
      take: 25,
    });
    if (!sessions.length) return anonymous(true);

    const online = sessions.some((session) =>
      session.status === "ACTIVE" &&
      isRadiusSessionFresh(session.lastUpdateAt, session.startedAt, now, SESSION_FRESHNESS_MS),
    );

    const summary = await buildServiceSummary(service.id);
    const dailyUsage = historyRequested
      ? await buildServiceDailyUsage(service.id, { days: 14 })
      : null;

    const result = ok({
      authenticated: true,
      online,
      service: { name: service.name, status: service.status },
      subscription: summary.activeSubscription,
      ...(dailyUsage
        ? {
            dailyUsage: {
              days: dailyUsage.days,
              truncated: dailyUsage.truncated,
              timeZone: "Africa/Lagos",
              derivedNote: "Daily totals are calculated from RADIUS accounting counter deltas. Today's usage updates after the NAS interim accounting interval.",
            },
          }
        : {}),
    }, 200, {
      "Cache-Control": "no-store, private",
      "Pragma": "no-cache",
    });
    if (mintedCredential) {
      result.cookies.set(mintedCredential.cookieName, mintedCredential.cookieValue, {
        ...HOTSPOT_RECONNECT_COOKIE_OPTIONS,
        expires: mintedCredential.expiresAt,
        maxAge: Math.max(0, Math.floor((mintedCredential.expiresAt.getTime() - Date.now()) / 1000)),
      });
    }
    return result;
  });
  // Account data and liveness must never be cached, including failures.
  response.headers.set("Cache-Control", "no-store, private");
  response.headers.set("Pragma", "no-cache");
  return response;
}
