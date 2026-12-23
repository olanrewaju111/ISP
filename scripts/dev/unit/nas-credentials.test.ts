import { afterEach, describe, expect, test } from "bun:test";
import { decryptNasSecret, encryptNasSecret, isEncryptedNasSecret } from "@/lib/nas-credentials";

const originalKey = process.env.HFX_NAS_CREDENTIAL_KEY;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalKey === undefined) delete process.env.HFX_NAS_CREDENTIAL_KEY;
  else process.env.HFX_NAS_CREDENTIAL_KEY = originalKey;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("NAS credential encryption", () => {
  test("encrypts with AES-GCM and decrypts only with the same NAS/field context", () => {
    process.env.HFX_NAS_CREDENTIAL_KEY = "11".repeat(32);
    process.env.NODE_ENV = "test";
    const encrypted = encryptNasSecret("not-a-real-secret", "NAS-1:api");
    expect(isEncryptedNasSecret(encrypted)).toBe(true);
    expect(encrypted).not.toContain("not-a-real-secret");
    expect(decryptNasSecret(encrypted, "NAS-1:api")).toBe("not-a-real-secret");
    expect(() => decryptNasSecret(encrypted, "NAS-1:coa")).toThrow();
  });

  test("uses a fresh nonce for every encryption", () => {
    process.env.HFX_NAS_CREDENTIAL_KEY = "22".repeat(32);
    const a = encryptNasSecret("same-secret", "NAS-1:api");
    const b = encryptNasSecret("same-secret", "NAS-1:api");
    expect(a).not.toBe(b);
    expect(decryptNasSecret(a, "NAS-1:api")).toBe("same-secret");
    expect(decryptNasSecret(b, "NAS-1:api")).toBe("same-secret");
  });

  test("rejects missing or malformed encryption keys", () => {
    process.env.HFX_NAS_CREDENTIAL_KEY = "bad";
    expect(() => encryptNasSecret("secret", "NAS-1:api")).toThrow();
  });

  test("production refuses legacy plaintext NAS credentials", () => {
    process.env.NODE_ENV = "production";
    expect(() => decryptNasSecret("legacy-plaintext", "NAS-1:api")).toThrow(/Legacy plaintext/);
  });

  test("non-production permits legacy test fixtures while migration is pending", () => {
    process.env.NODE_ENV = "test";
    expect(decryptNasSecret("fixture-secret", "NAS-1:api")).toBe("fixture-secret");
  });
});
