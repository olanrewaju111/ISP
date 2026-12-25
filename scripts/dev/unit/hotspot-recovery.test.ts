import { createHmac } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import {
  decryptReconnectSecret,
  digestHotspotRecoveryCode,
  encryptReconnectSecret,
  issueReconnectCredential,
  recoveryCodeMatches,
} from "../../../src/lib/hotspot-credentials";
import {
  recoveryChallengeUsable,
  recoveryDisconnectJobRequeuePatch,
  recoveryDeviceMatches,
  recoveryFailureConsumesAttempt,
  recoveryNasEligible,
  recoveryResendCooldownOpen,
  recoverySessionDisconnectAdapter,
} from "../../../src/lib/hotspot-recovery";

describe("hotspot recovery cryptography and policy", () => {
  const previousKey = process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
  const previousPepper = process.env.HFX_HOTSPOT_RECOVERY_PEPPER;

  afterAll(() => {
    if (previousKey === undefined) delete process.env.HFX_HOTSPOT_CREDENTIAL_KEY;
    else process.env.HFX_HOTSPOT_CREDENTIAL_KEY = previousKey;
    if (previousPepper === undefined) delete process.env.HFX_HOTSPOT_RECOVERY_PEPPER;
    else process.env.HFX_HOTSPOT_RECOVERY_PEPPER = previousPepper;
  });

  test("OTP digests are keyed and stable for the same code", () => {
    process.env.HFX_HOTSPOT_RECOVERY_PEPPER = "test-pepper-value-that-is-long-enough-32-bytes";
    const digest = digestHotspotRecoveryCode("123456");
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digestHotspotRecoveryCode("123456")).toBe(digest);
    expect(digestHotspotRecoveryCode("123457")).not.toBe(digest);
    expect(recoveryCodeMatches("123456", digest)).toBe(true);
    expect(recoveryCodeMatches("123456", digest, "another-test-pepper-that-is-long-enough")).toBe(false);
  });

  test("reconnect secrets use randomized authenticated encryption bound to username and subscription", () => {
    process.env.HFX_HOTSPOT_CREDENTIAL_KEY = Buffer.alloc(32, 7).toString("base64");
    const issued = issueReconnectCredential();
    const context = { username: issued.username, subscriptionId: "sub-test-123" };
    const first = encryptReconnectSecret(issued.secret, context);
    const second = encryptReconnectSecret(issued.secret, context);
    expect(first).not.toBe(second);
    expect(first.startsWith("v2:")).toBe(true);
    expect(decryptReconnectSecret(first, context)).toBe(issued.secret);
    expect(() => decryptReconnectSecret(first, { ...context, subscriptionId: "other-sub" })).toThrow();
    const tampered = first.split(":");
    const tag = Buffer.from(tampered[2], "base64url");
    tag[0] ^= 0xff;
    tampered[2] = tag.toString("base64url");
    expect(() => decryptReconnectSecret(tampered.join(":"), context)).toThrow();
  });

  test("accepts only live unconsumed challenges below the attempt ceiling", () => {
    const now = new Date("2026-12-19T12:00:00.000Z");
    const base = { expiresAt: new Date(now.getTime() + 60_000), consumedAt: null as Date | null, attempts: 0 };
    expect(recoveryChallengeUsable(base, now)).toBe(true);
    expect(recoveryChallengeUsable({ ...base, attempts: 4 }, now)).toBe(true);
    expect(recoveryChallengeUsable({ ...base, expiresAt: now }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, consumedAt: now }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, attempts: 5 }, now)).toBe(false);
    expect(recoveryChallengeUsable({ ...base, attempts: -1 }, now)).toBe(false);
  });

  test("enforces a database-backed resend cooldown even after a challenge is consumed or exhausted", () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    expect(recoveryResendCooldownOpen({ createdAt: new Date(now.getTime() - 59_999) }, now)).toBe(false);
    expect(recoveryResendCooldownOpen({ createdAt: new Date(now.getTime() - 60_000) }, now)).toBe(true);
    expect(recoveryResendCooldownOpen({ createdAt: new Date(now.getTime() + 1_000) }, now)).toBe(false);
    expect(recoveryResendCooldownOpen({ createdAt: new Date(Number.NaN) }, now)).toBe(false);
  });

  test("only escalated recovery disconnect jobs are reset for a fresh retry", () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    expect(recoveryDisconnectJobRequeuePatch("CONFIRMED", now)).toBeNull();
    expect(recoveryDisconnectJobRequeuePatch("PROCESSING", now)).toBeNull();
    expect(recoveryDisconnectJobRequeuePatch("RETRYING", now)).toBeNull();
    expect(recoveryDisconnectJobRequeuePatch("ESCALATED", now)).toEqual({
      status: "PENDING",
      attempts: 0,
      maxAttempts: 8,
      nextAttemptAt: now,
      lastAttemptAt: null,
      resolvedAt: null,
      lastError: null,
    });
  });

  test("remote wrong-code probes do not consume the recipient's OTP attempt budget", () => {
    const pepper = "test-pepper-value-that-is-long-enough-32-bytes";
    process.env.HFX_HOTSPOT_RECOVERY_PEPPER = pepper;
    const requesterIp = "203.0.113.10";
    const requesterHash = createHmac("sha256", pepper).update(`hotspot-ip:v1:${requesterIp}`).digest("hex");
    expect(recoveryFailureConsumesAttempt(requesterHash, requesterIp)).toBe(true);
    expect(recoveryFailureConsumesAttempt(requesterHash, "203.0.113.11")).toBe(false);
    expect(recoveryFailureConsumesAttempt(null, "203.0.113.11")).toBe(true);
  });

  test("binds recovery to the same canonical MAC only", () => {
    expect(recoveryDeviceMatches("AA:BB:CC:DD:EE:FF", "aa-bb-cc-dd-ee-ff")).toBe(true);
    expect(recoveryDeviceMatches("AA:BB:CC:DD:EE:FF", "AA:BB:CC:DD:EE:00")).toBe(false);
    expect(recoveryDeviceMatches("invalid", "AA:BB:CC:DD:EE:FF")).toBe(false);
  });

  test("selects disconnect adapter from each session's own NAS capabilities", () => {
    const coaNas = { coaSecret: "encrypted-coa", apiBaseUri: null, apiUsername: null, apiSecret: null };
    const apiNas = { coaSecret: null, apiBaseUri: "https://10.0.0.2/", apiUsername: "ops", apiSecret: "encrypted-api" };
    const dualNas = { coaSecret: "encrypted-coa", apiBaseUri: "https://10.0.0.2/", apiUsername: "ops", apiSecret: "encrypted-api" };
    expect(recoverySessionDisconnectAdapter(coaNas, "acct-1")).toBe("RADIUS_COA");
    expect(recoverySessionDisconnectAdapter(coaNas, null)).toBeNull();
    expect(recoverySessionDisconnectAdapter(apiNas, "acct-2")).toBe("MIKROTIK_API");
    expect(recoverySessionDisconnectAdapter(dualNas, "acct-3")).toBe("RADIUS_COA");
    expect(recoverySessionDisconnectAdapter(null, "acct-4")).toBeNull();
  });

  test("requires an online MikroTik with a private hotspot address", () => {
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1" })).toBe(true);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1:8080" })).toBe(true);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "nas-epe-01.int.heedfx.com:8088" })).toBe(true);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.0.0.0" })).toBe(false);
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "127.0.0.1:8080" })).toBe(false);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "OFFLINE", hotspotAddress: "10.10.10.1" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "OTHER", status: "ONLINE", hotspotAddress: "10.10.10.1" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: null })).toBe(false);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "203.0.113.10" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.999" })).toBe(false);
    expect(recoveryNasEligible({ vendor: "MIKROTIK", status: "ONLINE", hotspotAddress: "10.10.10.1:99999" })).toBe(false);
    expect(recoveryNasEligible(null)).toBe(false);
  });
});
