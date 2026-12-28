import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hashPassword, isLegacyHash, verifyPassword } from "../../../src/lib/password-hash.mjs";

describe("asynchronous password hashing", () => {
  test("hashes and verifies passwords without exposing the plaintext", async () => {
    const stored = await hashPassword("correct horse battery staple");
    expect(stored).toMatch(/^hfx2:[a-f0-9]{32}:[a-f0-9]{64}$/);
    expect(stored).not.toContain("correct horse");
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
    expect(await verifyPassword("wrong password", stored)).toBe(false);
    expect(isLegacyHash(stored)).toBe(false);
  });

  test("continues to verify legacy SHA-256 rows for upgrade-on-login", async () => {
    const legacy = createHash("sha256").update("hfx-demo:legacy-password").digest("hex");
    expect(isLegacyHash(legacy)).toBe(true);
    expect(await verifyPassword("legacy-password", legacy)).toBe(true);
    expect(await verifyPassword("wrong-password", legacy)).toBe(false);
  });

  test("rejects malformed scrypt records", async () => {
    expect(await verifyPassword("password", "hfx2:bad:record")).toBe(false);
    expect(await verifyPassword("password", "hfx2:" + "a".repeat(32) + ":zz")).toBe(false);
  });
});
