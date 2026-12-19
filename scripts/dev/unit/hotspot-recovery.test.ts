import { afterAll, describe, expect, test } from "bun:test";
import {
  decryptHotspotDevicePassword,
  encryptHotspotDevicePassword,
  hotspotRecoveryCodeDigest,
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
