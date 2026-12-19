import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { dispatchOtp } from "@/lib/otp-delivery";
import { normalizeMac } from "@/lib/hotspot";
import {
  digestHotspotRecoveryCode, HOTSPOT_RECOVERY_MAX_ATTEMPTS, HOTSPOT_RECOVERY_TTL_MS,
  issueReconnectCredential, encryptReconnectSecret, HOTSPOT_RECONNECT_COOKIE,
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
} from "@/lib/hotspot-credentials";

const pepper = () => {
  const value = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? "";
  if (value.length < 32) throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  return value;
};
const contactDigest = (email: string) => createHmac("sha256", pepper()).update(`hotspot-contact:v1:${email.toLowerCase()}`).digest("hex");
const ipDigest = (ip: string) => createHmac("sha256", pepper()).update(`hotspot-ip:v1:${ip}`).digest("hex");

export const HOTSPOT_RECOVERY_GENERIC = {
  accepted: true,
  message: "If the account and active hotspot subscription match, a verification code has been sent to its verified contact.",
};

/**
 * Start a recovery challenge only for an active voucher subscription owned by
 * a verified customer portal identity. The public response is intentionally
 * identical for missing, inactive, unverified and eligible references.
 */
export async function requestHotspotRecovery(input: {
  subscriptionReference: string;
  email: string;
  ip: string;
}): Promise<typeof HOTSPOT_RECOVERY_GENERIC & { devVerificationCode?: string }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !/^HFX-SUB-[A-Z0-9-]{3,32}$/i.test(input.subscriptionReference)) {
    return HOTSPOT_RECOVERY_GENERIC;
  }

  const sub = await db.subscription.findUnique({
    where: { reference: input.subscriptionReference.toUpperCase() },
    include: {
      account: { include: { customer: true, portalUser: true } },
      service: true,
    },
  });
  const now = new Date();
  const portalUser = sub?.account.portalUser;
  const eligible = Boolean(
    sub && sub.source === "VOUCHER" && sub.voucherId &&
    sub.status === "ACTIVE" && (!sub.expiryTime || sub.expiryTime > now) &&
    sub.service.type === "HOTSPOT" && sub.service.status === "ACTIVE" &&
    sub.account.status === "ACTIVE" && sub.account.customer.status === "ACTIVE" &&
    portalUser && portalUser.status === "ACTIVE" && portalUser.contactVerified &&
    portalUser.email.toLowerCase() === email && sub.account.customer.verifiedEmail
  );
  if (!eligible || !sub || !portalUser) return HOTSPOT_RECOVERY_GENERIC;

  const code = String(randomInt(100000, 1_000_000));
  const digest = digestHotspotRecoveryCode(code, pepper());
  if (!digest) throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  const expiresAt = new Date(now.getTime() + HOTSPOT_RECOVERY_TTL_MS);
  const cHash = contactDigest(email);

  await db.$transaction(async (tx) => {
    await tx.hotspotRecoveryChallenge.updateMany({
      where: { accountId: sub.customerAccountId, subscriptionId: sub.id, consumedAt: null },
      data: { consumedAt: now },
    });
    await tx.hotspotRecoveryChallenge.create({
      data: {
        accountId: sub.customerAccountId,
        subscriptionId: sub.id,
        contactHash: cHash,
        channel: "EMAIL",
        codeDigest: digest,
        expiresAt,
        requesterIpHash: ipDigest(input.ip),
      },
    });
  });

  const delivery = await dispatchOtp({
    purpose: "HOTSPOT_RECOVERY",
    email,
    phone: sub.account.customer.verifiedPhone ? sub.account.customer.phone : null,
    code,
    customerAccountId: sub.customerAccountId,
  });
  const echo = process.env.HFX_EXPOSE_OTP_IN_RESPONSE === "1" || (process.env.HFX_EXPOSE_OTP_IN_RESPONSE !== "0" && process.env.NODE_ENV !== "production");
  if (!delivery.some((item) => item.sent) && !echo) {
    // Do not leave an undelivered production challenge usable. Development
    // echo is explicitly gated and exists only for local integration tests.
    await db.hotspotRecoveryChallenge.updateMany({
      where: { accountId: sub.customerAccountId, subscriptionId: sub.id, contactHash: cHash, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }
  return echo
    ? { ...HOTSPOT_RECOVERY_GENERIC, devVerificationCode: code }
    : HOTSPOT_RECOVERY_GENERIC;
}

/**
 * Consume a one-time OTP and rotate the device credential in one transaction.
 * A successful recovery revokes every prior credential for this subscription.
 */
export async function completeHotspotRecovery(input: {
  subscriptionReference: string;
  email: string;
  code: string;
  mac: string;
  nas: string;
  ip: string;
}): Promise<{ cookieValue: string; cookieName: string; cookieOptions: typeof HOTSPOT_RECONNECT_COOKIE_OPTIONS; username: string }> {
  const email = input.email.trim().toLowerCase();
  const mac = normalizeMac(input.mac);
  if (!mac || !/^\d{6}$/.test(input.code) || !/^HFX-SUB-[A-Z0-9-]{3,32}$/i.test(input.subscriptionReference)) {
    throw new ApiError("RECOVERY_INVALID", "Verification could not be completed. Request a new code and try again.", 400);
  }

  const sub = await db.subscription.findUnique({
    where: { reference: input.subscriptionReference.toUpperCase() },
    include: {
      account: { include: { customer: true, portalUser: true } },
      service: { include: { nasDevice: true } },
    },
  });
  const portalUser = sub?.account.portalUser;
  const now = new Date();
  if (!sub || sub.source !== "VOUCHER" || !sub.voucherId || sub.status !== "ACTIVE" ||
      (sub.expiryTime && sub.expiryTime <= now) || sub.service.type !== "HOTSPOT" ||
      sub.service.status !== "ACTIVE" || sub.account.status !== "ACTIVE" ||
      sub.account.customer.status !== "ACTIVE" || !portalUser || portalUser.status !== "ACTIVE" ||
      !portalUser.contactVerified || !sub.account.customer.verifiedEmail ||
      portalUser.email.toLowerCase() !== email) {
    throw new ApiError("RECOVERY_INVALID", "Verification could not be completed. Request a new code and try again.", 400);
  }

  const nas = await db.nASDevice.findFirst({
    where: { code: input.nas.trim().slice(0, 60), status: "ONLINE" },
    select: { id: true, code: true },
  });
  if (!nas || (sub.service.nasDeviceId && sub.service.nasDeviceId !== nas.id)) {
    throw new ApiError("RECOVERY_INVALID", "Verification could not be completed. Request a new code and try again.", 400);
  }

  const cHash = contactDigest(email);
  const challenge = await db.hotspotRecoveryChallenge.findFirst({
    where: {
      accountId: sub.customerAccountId,
      subscriptionId: sub.id,
      contactHash: cHash,
      consumedAt: null,
      expiresAt: { gt: now },
      attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!challenge) throw new ApiError("RECOVERY_INVALID", "Verification code is invalid or expired", 400);

  const presentedDigest = digestHotspotRecoveryCode(input.code, pepper());
  const digestA = Buffer.from(presentedDigest);
  const digestB = Buffer.from(challenge.codeDigest);
  const matches = digestA.length === digestB.length && timingSafeEqual(digestA, digestB);
  if (!matches) {
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null, attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    throw new ApiError("RECOVERY_INVALID", "Verification code is invalid or expired", 400);
  }

  const issued = issueReconnectCredential(now.getTime());
  const ciphertext = encryptReconnectSecret(issued.secret);
  const cookieValue = `${issued.username}.${issued.secret}`;

  await db.$transaction(async (tx) => {
    const consumed = await tx.hotspotRecoveryChallenge.updateMany({
      where: {
        id: challenge.id,
        consumedAt: null,
        expiresAt: { gt: now },
        attempts: challenge.attempts,
      },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) throw new ApiError("RECOVERY_INVALID", "Verification code is invalid or expired", 400);

    await tx.hotspotReconnectCredential.updateMany({
      where: { subscriptionId: sub.id, revokedAt: null },
      data: { revokedAt: now, revocationReason: "RECOVERY_ROTATION" },
    });
    await tx.hotspotReconnectCredential.create({
      data: {
        username: issued.username,
        secretDigest: issued.digest,
        secretCiphertext: ciphertext,
        subscriptionId: sub.id,
        serviceId: sub.serviceId,
        deviceMac: mac,
        nasDeviceId: nas.id,
        expiresAt: issued.expiresAt,
      },
    });
    await tx.auditLog.create({
      data: {
        actorType: "CUSTOMER",
        actorId: null,
        actorName: email,
        action: "HOTSPOT_CREDENTIAL_RECOVERED",
        entityType: "Subscription",
        entityId: sub.id,
        afterJson: JSON.stringify({ deviceMac: mac, nas: nas.code, revokedPriorCredentials: true }),
        source: "captive_portal_recovery",
      },
    });
  });

  return {
    cookieValue,
    cookieName: HOTSPOT_RECONNECT_COOKIE,
    cookieOptions: HOTSPOT_RECONNECT_COOKIE_OPTIONS,
    username: issued.username,
  };
}
