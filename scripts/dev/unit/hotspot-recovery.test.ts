import { afterAll, describe, expect, test } from "bun:test";
import {
  decryptHotspotDevicePassword,
  encryptHotspotDevicePassword,
  hotspotRecoveryCodeDigest,
  recoveryChallengeUsable,
  recoveryDeviceMatches,
  recoveryNasEligible,
} from "@/lib/hotspot-recovery";

describe("hotspot recovery cryptography", () => {
  const oldKey = process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY;
  const oldPepper = process.env.HOTSPOT_RECOVERY_PEPPER;

  afterAll(() => {
    if (oldKey === undefined) delete process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY;
    else process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY = oldKey;
    if (oldPepper === undefined) delete process.env.HOTSPOT_RECOVERY_PEPPER;
    else process.env.HOTSPOT_RECOVERY_PEPPER = oldPepper;
  });

  test("OTP digests are keyed and stable for the same code", () => {
    process.env.HOTSPOT_RECOVERY_PEPPER = "test-pepper-value-that-is-long-enough-32-bytes";
    const digest = hotspotRecoveryCodeDigest("123456");
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(hotspotRecoveryCodeDigest("123456")).toBe(digest);
    expect(hotspotRecoveryCodeDigest("123457")).not.toBe(digest);
  });

  test("device passwords use randomized authenticated encryption", () => {
    process.env.HOTSPOT_CREDENTIAL_ENCRYPTION_KEY = "a".repeat(64);
    const secret = "random-device-password-that-is-never-returned-again";
    const first = encryptHotspotDevicePassword(secret);
    const second = encryptHotspotDevicePassword(secret);
    expect(first).not.toBe(second);
    expect(decryptHotspotDevicePassword(first)).toBe(secret);
    expect(decryptHotspotDevicePassword(second)).toBe(secret);
    const parts = first.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decryptHotspotDevicePassword(parts.join(":"))).toThrow();
  });
});


describe("hotspot recovery challenge policy", () => {
  const now = new Date("2026-12-19T12:00:00.000Z");
  const base = {
    expiresAt: new Date(now.getTime() + 60_000),
    consumedAt: null as Date | null,
    attempts: 0,
  };

  test("accepts a live, unconsumed challenge below the attempt ceiling", () => {
    expect(recoveryChallengeUsable(base, now)).toBe(true);
    expect(recoveryChallengeUsable({ ...base, attempts: 4 }, now)).toBe(true);
  });

  test("rejects expired, consumed and exhausted challenges", () => {
    expect(recoveryChallengeUsable({ ...base, expiresAt: now }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, consumedAt: now }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, attempts: 5 }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, attempts: -1 }, now)).toBe(false);
  });

  test("binds credential identity to the same canonical MAC only", () => {
    expect(recoveryDeviceMatches("AA:BB:CC:DD:EE:FF", "aa-bb-cc-dd-ee-ff")).toBe(true);
    expect(recoveryDeviceMatches("AA:BB:CC:DD:EE:FF", "AA:BB:CC:DD:EE:00")).toBe(false);
    expect(recoveryDeviceMatches("invalid", "AA:BB:CC:DD:EE:FF")).toBe(false);
  });
});


describe("hotspot recovery NAS eligibility", () => {
  test("requires an online MikroTik with a configured hotspot address", () => {
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1" })).toBe(true);\n    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1:8080" })).toBe(true);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "OFFLINE", hotspotAddress: "10.10.10.1" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "OTHER", status: "ONLINE", hotspotAddress: "10.10.10.1" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: null })).toBe(false);\n    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "203.0.113.10" })).toBe(false);\n    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.999" })).toBe(false);\n    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1:99999" })).toBe(false);
    expect(recoveryNasEligible(null)).toBe(false);
  });
});
