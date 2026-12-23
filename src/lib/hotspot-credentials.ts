import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/**
 * Hotspot credentials are separate from the printable voucher. The raw value
 * exists only at issuance and in the browser/NAS exchange; storage contains a
 * one-way verifier plus an authenticated encrypted envelope for CHAP. A reconnect credential is a bearer secret and must never be
 * logged, returned by status endpoints, or stored in plaintext.
 */
export const HOTSPOT_RECONNECT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES = [
  "VOUCHER", "WALLET", "PAYMENT", "ADMIN_GRANT", "COMPLIMENTARY", "PROMOTION",
] as const;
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

/**
 * RADIUS CHAP requires the original secret to verify the challenge response.
 * Keep that value envelope-encrypted with an independent 256-bit deployment
 * key; the digest remains the lookup/PAP verifier. Never use a digest as a
 * CHAP password and never silently downgrade CHAP to PAP.
 */
function reconnectEncryptionKey(): Buffer {
  const encoded = process.env.HFX_HOTSPOT_CREDENTIAL_KEY ?? "";
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("HFX_HOTSPOT_CREDENTIAL_KEY must be a base64-encoded 32-byte key");
  return key;
}

export type ReconnectSecretContext = { username: string; subscriptionId: string };

function reconnectSecretAad(context: ReconnectSecretContext): Buffer {
  if (!/^HFXD-[A-F0-9]{32}$/.test(context.username) || !context.subscriptionId || context.subscriptionId.length > 128) {
    throw new Error("Invalid reconnect secret context");
  }
  return Buffer.from(JSON.stringify(["myWorldConnect:hotspot-reconnect:v2", context.username, context.subscriptionId]), "utf8");
}

export function encryptReconnectSecret(secret: string, context: ReconnectSecretContext): string {
  if (!digestReconnectSecret(secret)) throw new Error("Invalid reconnect secret");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", reconnectEncryptionKey(), iv);
  cipher.setAAD(reconnectSecretAad(context));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function decryptReconnectSecret(envelope: string, context: ReconnectSecretContext): string {
  const [version, ivText, tagText, ciphertextText] = envelope.split(":");
  if (version !== "v2" || !ivText || !tagText || !ciphertextText) throw new Error("Invalid reconnect secret envelope");
  const iv = Buffer.from(ivText, "base64url");
  const tag = Buffer.from(tagText, "base64url");
  const ciphertext = Buffer.from(ciphertextText, "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length < 32 || ciphertext.length > 128) {
    throw new Error("Invalid reconnect secret envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", reconnectEncryptionKey(), iv);
  decipher.setAAD(reconnectSecretAad(context));
  decipher.setAuthTag(tag);
  const secret = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  if (!digestReconnectSecret(secret)) throw new Error("Invalid decrypted reconnect secret");
  return secret;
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
  secure: process.env.AUTH_COOKIE_SECURE === "true",
  sameSite: "lax" as const,
  path: "/",
  domain: process.env.HFX_COOKIE_DOMAIN?.trim() || ".int.myworldconnect.com",
};
