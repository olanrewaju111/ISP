import { createHmac, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Hotspot credentials are separate from the printable voucher. The raw value
 * exists only at issuance and in the browser/NAS exchange; storage contains a
 * one-way digest. A reconnect credential is a bearer secret and must never be
 * logged, returned by status endpoints, or stored in plaintext.
 */
export const HOTSPOT_RECONNECT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HOTSPOT_RECOVERY_TTL_MS = 10 * 60 * 1000;
export const HOTSPOT_RECOVERY_MAX_ATTEMPTS = 5;

export type IssuedReconnectCredential = {
  username: string;
  secret: string;
  digest: string;
  expiresAt: Date;
};

export function issueReconnectCredential(now = Date.now(), ttlMs = HOTSPOT_RECONNECT_TTL_MS): IssuedReconnectCredential {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > HOTSPOT_RECONNECT_TTL_MS) {
    throw new RangeError("Invalid reconnect credential lifetime");
  }
  const username = `HFXD-${randomBytes(16).toString("hex").toUpperCase()}`;
  const secret = randomBytes(32).toString("base64url");
  return {
    username,
    secret,
    digest: digestReconnectSecret(secret),
    expiresAt: new Date(now + ttlMs),
  };
}

export function digestReconnectSecret(secret: string): string {
  if (!/^[A-Za-z0-9_-]{40,50}$/.test(secret)) return "";
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function reconnectSecretMatches(secret: string, storedDigest: string): boolean {
  const digest = digestReconnectSecret(secret);
  if (!digest || !/^[a-f0-9]{64}$/i.test(storedDigest)) return false;
  const a = Buffer.from(digest, "hex");
  const b = Buffer.from(storedDigest, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Recovery OTPs have only six digits, so use a server-side HMAC pepper. */
export function newHotspotRecoveryCode(): string {
  return String(randomInt(100000, 1_000_000));
}

export function digestHotspotRecoveryCode(code: string, pepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? ""): string {
  if (!/^\d{6}$/.test(code) || pepper.length < 32) return "";
  return createHmac("sha256", pepper).update(`myworldconnect:hotspot-recovery:v1:${code}`).digest("hex");
}

export function recoveryCodeMatches(code: string, storedDigest: string, pepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER ?? ""): boolean {
  const digest = digestHotspotRecoveryCode(code, pepper);
  if (!digest || !/^[a-f0-9]{64}$/i.test(storedDigest)) return false;
  const a = Buffer.from(digest, "hex");
  const b = Buffer.from(storedDigest, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function recoveryWindowOpen(expiresAt: Date, attempts: number, now = Date.now()): boolean {
  return Number.isFinite(expiresAt.getTime())
    && expiresAt.getTime() > now
    && Number.isInteger(attempts)
    && attempts >= 0
    && attempts < HOTSPOT_RECOVERY_MAX_ATTEMPTS;
}

/** Cookie attributes shared by issuance and clearing routes. */
export const HOTSPOT_RECONNECT_COOKIE = "mwc_hotspot_reconnect";
export const HOTSPOT_RECONNECT_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
};
