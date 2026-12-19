<<<<<<< HEAD
import { createHmac } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { dispatchOtp } from "@/lib/otp-delivery";
import { dispatchEnforcement } from "@/lib/gateway";
import { normalizeMac } from "@/lib/hotspot";
import {
  digestHotspotRecoveryCode, HOTSPOT_RECOVERY_MAX_ATTEMPTS, HOTSPOT_RECOVERY_TTL_MS, newHotspotRecoveryCode, recoveryCodeMatches,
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

/**
 * Revoke the authorization record first, then disconnect any live NAS session.
 * If no real adapter/session identifier exists, record a FAILED enforcement
 * attempt instead of pretending that a database revocation killed live traffic.
 */
export async function disconnectHotspotCredentialSessions(usernames: string[]): Promise<{ disconnected: number; pending: number }> {
  if (!usernames.length) return { disconnected: 0, pending: 0 };
  const credentials = await db.hotspotReconnectCredential.findMany({
    where: { username: { in: usernames } },
    select: { username: true, deviceMac: true, nasDeviceId: true, subscriptionId: true, lastUsedAt: true },
  });
  const sessions = await db.radiusSession.findMany({
    where: { username: { in: usernames } },
    select: { username: true, subscriptionId: true, nasDeviceId: true, acctSessionId: true, status: true },
    take: 100,
  });
  let disconnected = 0;
  let pending = 0;

  for (const credential of credentials) {
    const credentialSessions = sessions.filter((row) => row.username === credential.username);
    const matchingSessions = credentialSessions.filter((row) => row.status === "ACTIVE" || row.status === "STALE");
    const nasId = matchingSessions[0]?.nasDeviceId ?? credential.nasDeviceId;
    if (!nasId) {
      if (credential.lastUsedAt && Date.now() - credential.lastUsedAt.getTime() < 5 * 60_000) {
        await db.enforcementLog.create({
          data: {
            subscriptionId: credential.subscriptionId,
            nasDeviceId: null,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            detail: "Credential was recently used but has no bound NAS identifier for session disconnect.",
          },
        });
        pending++;
      }
      continue;
    }
    const nas = await db.nASDevice.findUnique({
      where: { id: nasId },
      select: { coaSecret: true, apiBaseUri: true, apiUsername: true, apiSecret: true },
    });
    const apiReady = Boolean(nas?.apiBaseUri && nas.apiUsername && nas.apiSecret);

    // Accounting Start can race the revocation immediately after Access-Accept.
    // If the credential was just used but its session row has not arrived yet,
    // use the registered RouterOS API by the bound MAC where configured.
    if (!matchingSessions.length) {
      if (credentialSessions.some((row) => row.status === "STOPPED")) continue;
      const recentlyUsed = Boolean(credential.lastUsedAt && Date.now() - credential.lastUsedAt.getTime() < 5 * 60_000);
      if (!recentlyUsed) continue;
      if (apiReady) {
        const outcome = await dispatchEnforcement({
          subscriptionId: credential.subscriptionId,
          nasDeviceId: credential.nasDeviceId,
          operation: "DISCONNECT",
          adapter: "MIKROTIK_API",
          detail: "Disconnect recently authorized hotspot device after credential revocation",
          networkIdentity: credential.deviceMac,
        });
        if (outcome.status === "SUCCESS" && outcome.adapter !== "SIMULATED") disconnected++;
        else pending++;
      } else {
        await db.enforcementLog.create({
          data: {
            subscriptionId: credential.subscriptionId,
            nasDeviceId: credential.nasDeviceId,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            detail: "Credential was recently used but Accounting-Start is not present and no RouterOS API adapter is configured.",
          },
        });
        pending++;
      }
      continue;
    }

    for (const session of matchingSessions) {
      const coaReady = Boolean(nas?.coaSecret && session.acctSessionId);
      if (!coaReady && !apiReady) {
        await db.enforcementLog.create({
          data: {
            subscriptionId: session.subscriptionId,
            nasDeviceId: session.nasDeviceId,
            operation: "DISCONNECT",
            adapter: "RADIUS_COA",
            status: "FAILED",
            attempts: 1,
            detail: "Reconnect credential revoked, but no live CoA session identifier or configured RouterOS API adapter is available.",
          },
        });
        pending++;
        continue;
      }
      const outcome = await dispatchEnforcement({
        subscriptionId: session.subscriptionId ?? undefined,
        nasDeviceId: session.nasDeviceId,
        operation: "DISCONNECT",
        adapter: coaReady ? "RADIUS_COA" : "MIKROTIK_API",
        detail: "Disconnect active session after hotspot reconnect credential revocation",
        radiusUserName: coaReady ? session.username : undefined,
        acctSessionId: coaReady ? session.acctSessionId ?? undefined : undefined,
        networkIdentity: credential.deviceMac,
      });
      if (outcome.status === "SUCCESS" && outcome.adapter !== "SIMULATED") disconnected++;
      else pending++;
    }
  }
  return { disconnected, pending };
}

export const HOTSPOT_RECOVERY_GENERIC = {
  accepted: true,
  message: "If the account and active hotspot subscription match, a verification code will be sent to its verified contact.",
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

  const code = newHotspotRecoveryCode();
  const digest = digestHotspotRecoveryCode(code, pepper());
  if (!digest) throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  const expiresAt = new Date(now.getTime() + HOTSPOT_RECOVERY_TTL_MS);
  const cHash = contactDigest(email);

  const challengeRow = await db.hotspotRecoveryChallenge.upsert({
    where: { subscriptionId: sub.id },
    create: {
      accountId: sub.customerAccountId,
      subscriptionId: sub.id,
      contactHash: cHash,
      channel: "EMAIL",
      codeDigest: digest,
      expiresAt,
      attempts: 0,
      consumedAt: null,
      requesterIpHash: ipDigest(input.ip),
    },
    update: {
      accountId: sub.customerAccountId,
      contactHash: cHash,
      channel: "EMAIL",
      codeDigest: digest,
      expiresAt,
      attempts: 0,
      consumedAt: null,
      createdAt: now,
      requesterIpHash: ipDigest(input.ip),
    },
  });

  const delivery = await dispatchOtp({
    purpose: "HOTSPOT_RECOVERY",
    email,
    phone: sub.account.customer.verifiedPhone ? sub.account.customer.phone : null,
    code,
    ttlMinutes: HOTSPOT_RECOVERY_TTL_MS / 60_000,
    customerAccountId: sub.customerAccountId,
  });
  const echo = process.env.NODE_ENV !== "production" && process.env.HFX_EXPOSE_OTP_IN_RESPONSE !== "0";
  if (!delivery.some((item) => item.sent) && !echo) {
    // Do not leave an undelivered production challenge usable. Development
    // echo is explicitly gated and exists only for local integration tests.
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challengeRow.id, codeDigest: digest, consumedAt: null },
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
}): Promise<{ cookieValue: string; cookieName: string; cookieOptions: typeof HOTSPOT_RECONNECT_COOKIE_OPTIONS; username: string; disconnectPending: number; disconnectedSessions: number }> {
  const email = input.email.trim().toLowerCase();
  const mac = normalizeMac(input.mac);
  if (!mac || !/^\d{6}$/.test(input.code) || !/^HFX-SUB-[A-Z0-9-]{3,32}$/i.test(input.subscriptionReference)) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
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
      portalUser.email.toLowerCase() !== email || normalizeMac(sub.service.networkIdentity) !== mac) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const nas = await db.nASDevice.findFirst({
    where: { code: input.nas.trim().slice(0, 60), status: "ONLINE" },
    select: { id: true, code: true, vendor: true, hotspotAddress: true },
  });
  if (!nas || nas.vendor !== "MIKROTIK" || !nas.hotspotAddress ||
      (sub.service.nasDeviceId && sub.service.nasDeviceId !== nas.id)) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const cHash = contactDigest(email);
  const challenge = await db.hotspotRecoveryChallenge.findUnique({
    where: { subscriptionId: sub.id },
  });
  if (!challenge || challenge.accountId !== sub.customerAccountId || challenge.contactHash !== cHash ||
      challenge.consumedAt !== null || challenge.expiresAt <= now || challenge.attempts >= HOTSPOT_RECOVERY_MAX_ATTEMPTS) {
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }
  const challengeRow = challenge;

  const matches = recoveryCodeMatches(input.code, challengeRow.codeDigest, pepper());
  if (!matches) {
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challengeRow.id, consumedAt: null, attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);
  }

  const previousCredentials = await db.hotspotReconnectCredential.findMany({
    where: { subscriptionId: sub.id },
    select: { id: true, username: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const issued = issueReconnectCredential(now.getTime());
  let ciphertext: string;
  try {
    ciphertext = encryptReconnectSecret(issued.secret, { username: issued.username, subscriptionId: sub.id });
  } catch {
    throw new ApiError("CONFIGURATION", "Hotspot recovery is temporarily unavailable", 503);
  }
  const cookieValue = `${issued.username}.${issued.secret}`;

  const consumedAt = new Date();
  await db.$transaction(async (tx) => {
    const consumed = await tx.hotspotRecoveryChallenge.updateMany({
      where: {
        id: challengeRow.id,
        consumedAt: null,
        expiresAt: { gt: consumedAt },
        codeDigest: challengeRow.codeDigest,
        attempts: { lt: HOTSPOT_RECOVERY_MAX_ATTEMPTS },
      },
      data: { consumedAt },
    });
    if (consumed.count !== 1) throw new ApiError("RECOVERY_INVALID", "Recovery could not be completed. Request a new code and try again.", 400);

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
        rotatedFromId: previousCredentials[0]?.id ?? null,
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

  let enforcement = { disconnected: 0, pending: 0 };
  try {
    enforcement = await disconnectHotspotCredentialSessions(previousCredentials.map((row) => row.username));
  } catch {
    // The new credential is already committed and usable. Do not lose the
    // newly issued cookie because an old-session CoA/logging adapter failed.
    enforcement.pending = previousCredentials.length;
  }
  return {
    disconnectPending: enforcement.pending,
    disconnectedSessions: enforcement.disconnected,
    cookieValue,
    cookieName: HOTSPOT_RECONNECT_COOKIE,
    cookieOptions: HOTSPOT_RECONNECT_COOKIE_OPTIONS,
    username: issued.username,
  };
=======
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { dispatchOtp } from "@/lib/otp-delivery";
import { audit, newCorrelationId } from "@/lib/audit";
import { normalizeMac } from "@/lib/hotspot";
import { ApiError } from "@/lib/api";
import { remainingMb } from "@/lib/rollover";
import { selectActiveEntitlement } from "@/lib/subscription-entitlement";
import { isPrivateIpv4 } from "@/lib/url-guard";

const OTP_TTL_MS = 10 * 60_000;
const MAX_OTP_ATTEMPTS = 5;

export function recoveryNasEligible(nas: { vendor: string; status: string; hotspotAddress: string | null } | null | undefined): boolean {
  if (!nas || nas.vendor !== "MIKROTIK" || nas.status !== "ONLINE" || !nas.hotspotAddress) return false;
  const address = nas.hotspotAddress.trim();
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(address);
  if (!match) return false;
  const octets = match[1].split(".").map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return false;
  const [a, b] = octets;
  const rfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  const privateAddress = rfc1918 && isPrivateIpv4(match[1]);
  const labLoopback = a === 127 && Boolean(match[2]) && isPrivateIpv4(match[1]);
  const port = match[2] ? Number(match[2]) : 80;
  return (privateAddress || labLoopback) && port >= 1 && port <= 65535;
}

/** Pure recovery policy seams, shared by runtime guards and adversarial tests. */
export function recoveryChallengeUsable(
  challenge: { expiresAt: Date; consumedAt: Date | null; attempts: number },
  now = new Date(),
): boolean {
  return challenge.consumedAt === null &&
    challenge.expiresAt.getTime() > now.getTime() &&
    Number.isInteger(challenge.attempts) &&
    challenge.attempts >= 0 &&
    challenge.attempts < MAX_OTP_ATTEMPTS;
}

export function recoveryDeviceMatches(storedMac: string, presentedMac: string): boolean {
  const stored = normalizeMac(storedMac);
  const presented = normalizeMac(presentedMac);
  return Boolean(stored && presented && stored === presented);
}

function pepper(): Buffer {
  const raw = process.env.HOTSPOT_RECOVERY_PEPPER || process.env.RADIUS_REST_SECRET || "";
  if (Buffer.byteLength(raw) < 32) throw new Error("HOTSPOT_RECOVERY_PEPPER or a 32-byte RADIUS_REST_SECRET is required");
  return Buffer.from(raw);
}
export function hotspotRecoveryCodeDigest(code: string): string {
  return createHmac("sha256", pepper()).update(code.trim()).digest("hex");
}
function encryptionKey(): Buffer {
  const raw = process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY || "";
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("HOTSPOT_CREDENTIAL_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
  return key;
}
export function encryptHotspotDevicePassword(password: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return "v1:" + iv.toString("base64") + ":" + cipher.getAuthTag().toString("base64") + ":" + ciphertext.toString("base64");
}
export function decryptHotspotDevicePassword(value: string): string {
  const [version, iv, tag, ciphertext] = value.split(":");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Invalid encrypted device credential");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function requestHotspotRecovery(emailInput: string, macInput: string): Promise<void> {
  const email = emailInput.trim().toLowerCase();
  const mac = normalizeMac(macInput);
  if (!mac || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return;
  const user = await db.customerPortalUser.findUnique({
    where: { email },
    include: { account: { select: { id: true, status: true, customer: { select: { status: true } } } } },
  });
  if (!user || user.status !== "ACTIVE" || !user.contactVerified || user.account.status !== "ACTIVE" || user.account.customer.status !== "ACTIVE") return;
  const service = await db.service.findFirst({
    where: { networkIdentity: mac, customerAccountId: user.customerAccountId, type: "HOTSPOT", status: "ACTIVE" },
    include: { nasDevice: { select: { vendor: true, status: true, hotspotAddress: true } } },
  });
  if (!service || !recoveryNasEligible(service.nasDevice)) return;
  const serviceSubscriptions = await db.subscription.findMany({ where: { serviceId: service.id } });
  const currentEntitlement = selectActiveEntitlement(serviceSubscriptions).sub;
  if (!currentEntitlement || (currentEntitlement.dataAllowanceMb !== null && remainingMb(currentEntitlement) <= 0)) return;
  // Fail before sending an OTP if the instance cannot safely persist a usable credential.
  encryptionKey();
  pepper();
  const code = String(randomInt(100000, 1000000));
  const issuedAt = new Date();
  // Never replace a still-usable challenge on an unauthenticated request.
  // This prevents a caller who knows an email/MAC pair from invalidating the
  // customer's delivered OTP. The advisory lock makes check-and-create atomic.
  const challengeId = await db.$transaction(async (tx) => {
    const issuanceLock = `hotspot-recovery:${user.id}:${service.id}:${mac}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${issuanceLock}, 0))`;
    const existing = await tx.hotspotRecoveryChallenge.findFirst({
      where: {
        portalUserId: user.id, serviceId: service.id, deviceMac: mac,
        consumedAt: null, expiresAt: { gt: issuedAt }, attempts: { lt: MAX_OTP_ATTEMPTS },
      },
      select: { id: true },
    });
    if (existing) return null;
    const created = await tx.hotspotRecoveryChallenge.create({
      data: {
        portalUserId: user.id,
        serviceId: service.id,
        deviceMac: mac,
        codeDigest: hotspotRecoveryCodeDigest(code),
        expiresAt: new Date(issuedAt.getTime() + OTP_TTL_MS),
      },
      select: { id: true },
    });
    return created.id;
  });
  // A live challenge already exists: do not invalidate it or send a second,
  // potentially out-of-order code. The caller still receives the generic 202.
  if (!challengeId) return;
  const delivery = await dispatchOtp({
    purpose: "HOTSPOT_RECOVERY", email: user.email, phone: user.phone, code,
    customerAccountId: user.customerAccountId, ttlMinutes: OTP_TTL_MS / 60_000,
  });
  // If every delivery leg failed, release this challenge so a later request
  // can mint a replacement. A successful delivery remains valid.
  if (!delivery.some((attempt) => attempt.sent)) {
    await db.hotspotRecoveryChallenge.updateMany({
      where: { id: challengeId, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }
}

export async function completeHotspotRecovery(emailInput: string, macInput: string, code: string): Promise<{ username: string; password: string }> {
  const email = emailInput.trim().toLowerCase();
  const mac = normalizeMac(macInput);
  if (!mac || !/^\d{6}$/.test(code)) throw new ApiError("RECOVERY_INVALID", "Invalid or expired recovery code", 400);
  const user = await db.customerPortalUser.findUnique({ where: { email }, select: { id: true, customerAccountId: true, status: true, contactVerified: true } });
  if (!user || user.status !== "ACTIVE" || !user.contactVerified) throw new ApiError("RECOVERY_INVALID", "Invalid or expired recovery code", 400);
  const challenge = await db.hotspotRecoveryChallenge.findFirst({
    where: { portalUserId: user.id, deviceMac: mac, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: MAX_OTP_ATTEMPTS } },
    orderBy: { createdAt: "desc" },
  });
  if (!challenge || !recoveryChallengeUsable(challenge)) throw new ApiError("RECOVERY_INVALID", "Invalid or expired recovery code", 400);
  if (!safeEqual(hotspotRecoveryCodeDigest(code), challenge.codeDigest)) {
    await db.hotspotRecoveryChallenge.updateMany({ where: { id: challenge.id, consumedAt: null, attempts: { lt: MAX_OTP_ATTEMPTS } }, data: { attempts: { increment: 1 } } });
    throw new ApiError("RECOVERY_INVALID", "Invalid or expired recovery code", 400);
  }
  const password = randomBytes(32).toString("base64url");
  const username = "HFXD-" + randomBytes(18).toString("hex").toUpperCase();
  const encryptedPassword = encryptHotspotDevicePassword(password);
  const now = new Date();
  await db.$transaction(async (tx) => {
    const consumed = await tx.hotspotRecoveryChallenge.updateMany({
      where: { id: challenge.id, portalUserId: user.id, serviceId: challenge.serviceId, deviceMac: mac, consumedAt: null, expiresAt: { gt: now }, attempts: { lt: MAX_OTP_ATTEMPTS } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) throw new ApiError("RECOVERY_INVALID", "Invalid or expired recovery code", 400);
    const service = await tx.service.findFirst({
      where: { id: challenge.serviceId, customerAccountId: user.customerAccountId, networkIdentity: mac, type: "HOTSPOT", status: "ACTIVE", account: { status: "ACTIVE", customer: { status: "ACTIVE" } } },
      include: { nasDevice: { select: { vendor: true, status: true, hotspotAddress: true } } },
    });
    if (!service || !recoveryNasEligible(service.nasDevice)) {
      throw new ApiError("RECOVERY_INVALID", "A compatible online MikroTik hotspot is required for recovery", 400);
    }
    const serviceSubscriptions = await tx.subscription.findMany({ where: { serviceId: service.id } });
    const currentEntitlement = selectActiveEntitlement(serviceSubscriptions).sub;
    if (!currentEntitlement || (currentEntitlement.dataAllowanceMb !== null && remainingMb(currentEntitlement, now) <= 0)) {
      throw new ApiError("RECOVERY_INVALID", "This service has no usable access entitlement", 400);
    }
    await tx.hotspotDeviceCredential.updateMany({ where: { serviceId: service.id, deviceMac: mac, revokedAt: null }, data: { revokedAt: now } });
    await tx.hotspotDeviceCredential.create({ data: { username, serviceId: service.id, deviceMac: mac, encryptedPassword } });
  });
  await audit({ actor: null, action: "HOTSPOT_DEVICE_CREDENTIAL_ISSUED", entityType: "Service", entityId: challenge.serviceId, after: { deviceMac: mac, credentialUsername: username, correlationId: newCorrelationId("hrec") }, source: "hotspot_recovery" });
  return { username, password };
}

export async function verifyHotspotDeviceCredential(username: string, password: string | null, macInput: string) {
  const mac = normalizeMac(macInput);
  if (!mac || !/^HFXD-[0-9A-F]{36}$/.test(username) || (password !== null && (!password || password.length > 128))) return null;
  const credential = await db.hotspotDeviceCredential.findUnique({ where: { username } });
  if (!credential || credential.revokedAt || !recoveryDeviceMatches(credential.deviceMac, mac)) return null;
  let expected: string;
  try { expected = decryptHotspotDevicePassword(credential.encryptedPassword); } catch { return null; }
  if (password !== null && !safeEqual(password, expected)) return null;
  const service = await db.service.findFirst({
    where: { id: credential.serviceId, type: "HOTSPOT", networkIdentity: mac, status: "ACTIVE", account: { status: "ACTIVE", customer: { status: "ACTIVE" } } },
    select: { id: true, nasDevice: { select: { code: true, hotspotAddress: true, vendor: true, status: true } } },
  });
  if (!service) return null;
  const subs = await db.subscription.findMany({ where: { serviceId: service.id } });
  const entitlement = selectActiveEntitlement(subs).sub;
  if (!entitlement || (entitlement.dataAllowanceMb !== null && remainingMb(entitlement) <= 0)) return null;
  return { credential, service, subscriptionId: entitlement.id, password: expected };
>>>>>>> origin/main
}
