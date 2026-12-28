import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

/** v2 format: `hfx2:<salt-hex>:<scrypt-hex>` — salted, 32-byte derived key. */
export async function hashPassword(pw) {
  const salt = randomBytes(16).toString("hex");
  const hash = (await scryptAsync(pw, salt, 32)).toString("hex");
  return `hfx2:${salt}:${hash}`;
}

/**
 * Constant-time verification across hash generations:
 * - `hfx2:` scrypt (current)
 * - legacy bare SHA-256 digest of `hfx-demo:<pw>` (original demo scheme)
 *
 * scrypt runs on libuv's worker pool instead of blocking the request event loop.
 */
export async function verifyPassword(pw, stored) {
  try {
    if (stored.startsWith("hfx2:")) {
      const [, salt, hash] = stored.split(":");
      if (!/^[a-f0-9]{32}$/i.test(salt ?? "") || !/^[a-f0-9]{64}$/i.test(hash ?? "")) return false;
      const given = await scryptAsync(pw, salt, 32);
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
