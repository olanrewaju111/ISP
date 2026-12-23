import { describe, expect, test } from "bun:test";
import {
  digestHotspotRecoveryCode,
  decryptReconnectSecret,
  digestReconnectSecret,
  encryptReconnectSecret,
  HOTSPOT_RECOVERY_MAX_ATTEMPTS,
  HOTSPOT_RECONNECT_COOKIE_OPTIONS,
  HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES,
  HOTSPOT_RECONNECT_TTL_MS,
  issueReconnectCredential,
  newHotspotRecoveryCode,
  recoveryCodeMatches,
  recoveryWindowOpen,
  reconnectSecretMatches,
} from "../../../src/lib/hotspot-credentials";

const pepper = "test-only-hotspot-recovery-pepper-0123456789";

describe("hotspot reconnect credentials", () => {
  test("issues high-entropy opaque bearer credentials with a separate RADIUS username", () => {
    const issued = issueReconnectCredential(1_000_000);
    expect(issued.username).toMatch(/^HFXD-[A-F0-9]{32}$/);
    expect(issued.secret).toMatch(/^[A-Za-z0-9_-]{40,50}$/);
    expect(issued.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.digest).not.toContain(issued.secret);
    expect(issued.expiresAt.getTime()).toBe(1_000_000 + HOTSPOT_RECONNECT_TTL_MS);
  });

  test("validates presented secret against digest without accepting malformed or wrong secrets", () => {
    const issued = issueReconnectCredential();
    expect(reconnectSecretMatches(issued.secret, issued.digest)).toBe(true);
    expect(reconnectSecretMatches("wrong-secret-value", issued.digest)).toBe(false);
    expect(reconnectSecretMatches("", issued.digest)).toBe(false);
    expect(reconnectSecretMatches(issued.secret, "not-a-digest")).toBe(false);
    expect(digestReconnectSecret("short")).toBe("");
  });

  test("encrypts CHAP secret with AES-256-GCM and detects tampering", () => {
    const previous = process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
    process.env.HFX_HOTSPOT_CREDENTIAL_KEY = Buffer.alloc(32, 7).toString("base64");
    try {
      const issued = issueReconnectCredential();
      const context = { username: issued.username, subscriptionId: "sub-test-123" };
      const envelope = encryptReconnectSecret(issued.secret, context);
      expect(envelope.startsWith("v2:")).toBe(true);
      expect(envelope).not.toContain(issued.secret);
      expect(decryptReconnectSecret(envelope, context)).toBe(issued.secret);
      expect(() => decryptReconnectSecret(envelope, { ...context, subscriptionId: "other-sub" })).toThrow();
      const tampered = envelope.split(":");
      const tag = Buffer.from(tampered[2], "base64url");
      tag[0] ^= 0xff;
      tampered[2] = tag.toString("base64url");
      expect(() => decryptReconnectSecret(tampered.join(":"), context)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
      else process.env.HFX_HOTSPOT_CREDENTIAL_KEY = previous;
    }
  });

  test("refuses to encrypt or decrypt without a valid deployment key", () => {
    const previous = process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
    delete process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
    try {
      const issued = issueReconnectCredential();
      expect(() => encryptReconnectSecret(issued.secret, { username: issued.username, subscriptionId: "sub-test-123" })).toThrow();
      expect(() => decryptReconnectSecret("v2:a:b:c", { username: issued.username, subscriptionId: "sub-test-123" })).toThrow();
    } finally {
      if (previous !== undefined) process.env.HFX_HOTSPOT_CREDENTIAL_KEY = previous;
    }
  });

  test("portal credential eligibility covers all supported hotspot entitlement sources", () => {
    expect(HOTSPOT_PORTAL_SUBSCRIPTION_SOURCES).toEqual([
      "VOUCHER", "WALLET", "PAYMENT", "ADMIN_GRANT", "COMPLIMENTARY", "PROMOTION",
    ]);
  });

  test("reconnect cookie is HttpOnly, same-site and path-scoped", () => {
    expect(HOTSPOT_RECONNECT_COOKIE_OPTIONS.httpOnly).toBe(true);
    expect(HOTSPOT_RECONNECT_COOKIE_OPTIONS.sameSite).toBe("lax");
    expect(HOTSPOT_RECONNECT_COOKIE_OPTIONS.path).toBe("/");
    // Host-only: never send this bearer credential to unrelated internal subdomains.
    expect(HOTSPOT_RECONNECT_COOKIE_OPTIONS).not.toHaveProperty("domain");
  });

  test("rejects unsafe or unbounded credential lifetimes", () => {
    expect(() => issueReconnectCredential(Date.now(), 1)).toThrow();
    expect(() => issueReconnectCredential(Date.now(), HOTSPOT_RECONNECT_TTL_MS + 1)).toThrow();
  });
});

describe("hotspot voucher recovery OTP", () => {
  test("uses CSPRNG six-digit codes and keyed digest at rest", () => {
    const code = newHotspotRecoveryCode();
    expect(code).toMatch(/^\d{6}$/);
    const digest = digestHotspotRecoveryCode(code, pepper);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain(code);
    expect(recoveryCodeMatches(code, digest, pepper)).toBe(true);
    expect(recoveryCodeMatches(code, digest, pepper + "wrong")).toBe(false);
    expect(recoveryCodeMatches("12345", digest, pepper)).toBe(false);
    expect(digestHotspotRecoveryCode(code, "short")).toBe("");
  });

  test("does not allow offline digest generation without a sufficiently strong pepper", () => {
    expect(digestHotspotRecoveryCode("123456", "")).toBe("");
    expect(digestHotspotRecoveryCode("123456", "too-short")).toBe("");
  });

  test("enforces OTP expiry and a strict attempt ceiling", () => {
    const expiry = new Date(10_000);
    expect(recoveryWindowOpen(expiry, 0, 9_999)).toBe(true);
    expect(recoveryWindowOpen(expiry, HOTSPOT_RECOVERY_MAX_ATTEMPTS - 1, 9_999)).toBe(true);
    expect(recoveryWindowOpen(expiry, 0, 10_000)).toBe(false);
    expect(recoveryWindowOpen(new Date(20_000), HOTSPOT_RECOVERY_MAX_ATTEMPTS)).toBe(false);
    expect(recoveryWindowOpen(new Date(20_000), -1)).toBe(false);
    expect(recoveryWindowOpen(new Date(NaN), 0)).toBe(false);
  });
});
