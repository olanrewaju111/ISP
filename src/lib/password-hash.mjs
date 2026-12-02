import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** v2 format: `hfx2:<salt-hex>:<scrypt-hex>` — salted, 32-byte derived key. */
export function hashPassword(pw) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(pw, salt, 32).toString("hex");
  return `hfx2:${salt}:${hash}`;
}

/**
 * Constant-time verification across hash generations:
 * - `hfx2:` scrypt (current)
 * - legacy bare SHA-256 digest of `hfx-demo:<pw>` (original demo scheme)
 */
export function verifyPassword(pw, stored) {
  try {
    if (stored.startsWith("hfx2:")) {
      const [, salt, hash] = stored.split(":");
      if (!salt || !hash) return false;
      const given = scryptSync(pw, salt, 32);
      const expected = Buffer.from(hash, "hex");
      return given.length === expected.length && timingSafeEqual(given, expected);
    }
    const given = createHash("sha256").update(`hfx-demo:${pw}`).digest("hex");
    const a = Buffer.from(given);
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Legacy = unsalted bare SHA-256 digest (64 hex chars) from the original scheme. */
export function isLegacyHash(stored) {
  return /^[0-9a-f]{64}$/i.test(stored);
}
