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
}
