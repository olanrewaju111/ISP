import { afterEach, describe, expect, test } from "bun:test";
import {
  digestHotspotRecoveryCode,
  digestReconnectSecret,
  HOTSPOT_RECOVERY_MAX_ATTEMPTS,
  HOTSPOT_RECOVERY_TTL_MS,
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
    expect(recoveryWindowOpen(expiry, 0, 10_000)).toBe(false);
    expect(recoveryWindowOpen(new Date(20_000), HOTSPOT_RECOVERY_MAX_ATTEMPTS)).toBe(false);
    expect(recoveryWindowOpen(new Date(20_000), -1)).toBe(false);
    expect(recoveryWindowOpen(new Date(NaN), 0)).toBe(false);
  });
});
