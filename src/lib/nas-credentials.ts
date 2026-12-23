import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";
const AAD_PREFIX = "myWorldConnect:nas-credential:v1:";

function keyBytes(): Buffer {
  const raw = (process.env.HFX_NAS_CREDENTIAL_KEY ?? "").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("HFX_NAS_CREDENTIAL_KEY must be exactly 64 hexadecimal characters (32 bytes)");
  }
  return Buffer.from(raw, "hex");
}

/** AES-256-GCM encryption with field/NAS-bound additional authenticated data. */
export function encryptNasSecret(plaintext: string, context: string): string {
  if (!plaintext || plaintext.length > 4096) throw new Error("NAS credential must contain 1–4096 characters");
  if (!context || context.length > 160) throw new Error("NAS credential context is invalid");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  cipher.setAAD(Buffer.from(AAD_PREFIX + context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, ciphertext].map((part) => part.toString("base64url")).join(":");
}

export function isEncryptedNasSecret(value: string | null | undefined): boolean {
  return Boolean(value?.startsWith(PREFIX));
}

/**
 * Production refuses legacy plaintext values: run the explicit migration tool
 * before enabling NAS adapters. Non-production keeps legacy fixtures usable.
 */
export function decryptNasSecret(value: string | null | undefined, context: string): string | null {
  if (!value) return null;
  if (!value.startsWith(PREFIX)) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Legacy plaintext NAS credential detected; run scripts/maintenance/encrypt-nas-credentials.ts before enabling NAS adapters");
    }
    return value;
  }
  const parts = value.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("NAS credential ciphertext format is invalid");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) throw new Error("NAS credential ciphertext is malformed");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(), iv);
  decipher.setAAD(Buffer.from(AAD_PREFIX + context, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
