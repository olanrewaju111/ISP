import { db } from "@/lib/db";
import { normalizeMac } from "@/lib/hotspot";
import {
  HOTSPOT_RECONNECT_COOKIE,
  HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES,
  decryptReconnectSecret,
  encryptReconnectSecret,
  issueReconnectCredential,
  reconnectSecretMatches,
} from "@/lib/hotspot-credentials";

export type HotspotPortalCredential = {
  cookieName: typeof HOTSPOT_RECONNECT_COOKIE;
  cookieValue: string;
  expiresAt: Date;
};

/**
 * Reuse the current device-bound reconnect credential or issue one for an
 * eligible active HotSpot subscription. Wallet, voucher and other supported
 * entitlement sources use the same device/NAS-bound credential path. The
 * browser receives only an HttpOnly cookie;
 * the RADIUS password remains encrypted at rest and never enters JSON/URLs.
 */
export async function ensureHotspotPortalCredential(input: {
  subscriptionReference: string | null;
  deviceMac: string;
  nasCode: string | null;
}): Promise<HotspotPortalCredential | null> {
  const mac = normalizeMac(input.deviceMac);
  const nasCode = input.nasCode?.trim().slice(0, 60) ?? "";
  if (!mac || !nasCode || !input.subscriptionReference) return null;

  const now = new Date();
  const sub = await db.subscription.findUnique({
    where: { reference: input.subscriptionReference },
    include: {
      account: { include: { customer: true } },
      service: { include: { nasDevice: true } },
    },
  });

  if (
    !sub ||
    // Wallet/payment subscriptions intentionally have no voucherId; the active
    // entitlement and device/NAS bindings below are the authorization boundary.
    !HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES.includes(sub.source as typeof HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES[number]) ||
    sub.status !== "ACTIVE" ||
    (sub.expiryTime && sub.expiryTime <= now) ||
    sub.account.status !== "ACTIVE" ||
    sub.account.customer.status !== "ACTIVE" ||
    sub.service.type !== "HOTSPOT" ||
    sub.service.status !== "ACTIVE" ||
    normalizeMac(sub.service.networkIdentity) !== mac ||
    !sub.service.nasDeviceId ||
    !sub.service.nasDevice ||
    sub.service.nasDeviceId !== sub.service.nasDevice.id ||
    (sub.service.nasDevice.code !== nasCode && sub.service.nasDevice.ipAddress !== nasCode) ||
    sub.service.nasDevice.status !== "ONLINE"
  ) {
    return null;
  }

  const existing = await db.hotspotReconnectCredential.findFirst({
    where: {
      subscriptionId: sub.id,
      serviceId: sub.serviceId,
      deviceMac: mac,
      nasDeviceId: sub.service.nasDeviceId,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    try {
      const secret = decryptReconnectSecret(existing.secretCiphertext, {
        username: existing.username,
        subscriptionId: existing.subscriptionId,
      });
      if (reconnectSecretMatches(secret, existing.secretDigest)) {
        return {
          cookieName: HOTSPOT_RECONNECT_COOKIE,
          cookieValue: `${existing.username}.${secret}`,
          expiresAt: existing.expiresAt,
        };
      }
    } catch {
      // Revoke a corrupt envelope below; never downgrade CHAP to a digest.
    }
    await db.hotspotReconnectCredential.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: now, revocationReason: "INVALID_ENVELOPE" },
    });
  }

  const issued = issueReconnectCredential(now.getTime());
  const ciphertext = encryptReconnectSecret(issued.secret, {
    username: issued.username,
    subscriptionId: sub.id,
  });

  await db.$transaction(async (tx) => {
    const [freshSub, freshService] = await Promise.all([
      tx.subscription.findUnique({
        where: { id: sub.id },
        select: { status: true, expiryTime: true, serviceId: true, source: true },
      }),
      tx.service.findUnique({
        where: { id: sub.serviceId },
        select: { type: true, status: true, networkIdentity: true, nasDeviceId: true },
      }),
    ]);
    const at = new Date();
    if (
      !freshSub ||
      freshSub.status !== "ACTIVE" ||
      !HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES.includes(freshSub.source as typeof HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES[number]) ||
      (freshSub.expiryTime && freshSub.expiryTime <= at) ||
      freshSub.serviceId !== sub.serviceId ||
      !freshService ||
      freshService.type !== "HOTSPOT" ||
      freshService.status !== "ACTIVE" ||
      normalizeMac(freshService.networkIdentity) !== mac ||
      freshService.nasDeviceId !== sub.service.nasDeviceId
    ) {
      throw new Error("Hotspot subscription changed while issuing its portal credential");
    }

    await tx.hotspotReconnectCredential.create({
      data: {
        username: issued.username,
        secretDigest: issued.digest,
        secretCiphertext: ciphertext,
        subscriptionId: sub.id,
        serviceId: sub.serviceId,
        deviceMac: mac,
        nasDeviceId: sub.service.nasDeviceId,
        expiresAt: issued.expiresAt,
      },
    });
  });

  return {
    cookieName: HOTSPOT_RECONNECT_COOKIE,
    cookieValue: `${issued.username}.${issued.secret}`,
    expiresAt: issued.expiresAt,
  };
}
