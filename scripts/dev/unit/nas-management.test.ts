import { afterEach, describe, expect, test } from "bun:test";
import { requireOnlineNasRadiusSecret, validateAdapterBaseUri } from "@/app/api/network/route";

const originalNodeEnv = process.env.NODE_ENV;
const originalLoopback = process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS;
const originalRadiusSecret = process.env.NAS_RADIUS_SECRET;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalLoopback === undefined) delete process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS;
  else process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS = originalLoopback;
  if (originalRadiusSecret === undefined) delete process.env.NAS_RADIUS_SECRET;
  else process.env.NAS_RADIUS_SECRET = originalRadiusSecret;
});

describe("NAS management URL allowlist", () => {
  test("allows HTTPS only when URL host is exactly the registered NAS IPv4", () => {
    process.env.NODE_ENV = "production";
    expect(validateAdapterBaseUri("https://10.22.32.1", "10.22.32.1")).toBe("https://10.22.32.1");
  });

  test("rejects a different private address even though it is RFC1918", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("https://10.22.32.2", "10.22.32.1")).toThrow(/exactly match/);
  });

  test("rejects hostnames and DNS aliases", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("https://router.internal.example", "10.22.32.1")).toThrow(/DNS names/);
  });

  test("rejects HTTP for non-loopback NAS management", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("http://10.22.32.1", "10.22.32.1")).toThrow(/HTTPS/);
  });

  test("rejects credentials, paths, queries and fragments", () => {
    process.env.NODE_ENV = "production";
    for (const url of [
      "https://user:pass@10.22.32.1",
      "https://10.22.32.1/rest",
      "https://10.22.32.1/?token=x",
      "https://10.22.32.1/#fragment",
    ]) {
      expect(() => validateAdapterBaseUri(url, "10.22.32.1")).toThrow();
    }
  });

  test("allows HTTP only for the explicit loopback simulator", () => {
    process.env.NODE_ENV = "test";
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS = "1";
    expect(validateAdapterBaseUri("http://127.0.0.1:8081", "127.0.0.1")).toBe("http://127.0.0.1:8081");
    expect(() => validateAdapterBaseUri("http://127.0.0.2:8081", "127.0.0.2")).toThrow(/HTTPS/);
  });
});

describe("online NAS shared-secret requirement", () => {
  test("ONLINE MikroTik NAS cannot be created or left without a secret", () => {
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", null)).toThrow(/requires an encrypted RADIUS\/CoA shared secret/);
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", undefined)).toThrow(/requires an encrypted RADIUS\/CoA shared secret/);
  });

  test("ONLINE MikroTik NAS with a configured secret is accepted", () => {
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "ab".repeat(32))).not.toThrow();
  });

  test("OFFLINE NAS records may omit CoA secret", () => {
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "OFFLINE", null)).not.toThrow();
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "OFFLINE", null)).not.toThrow();
  });

  test("ONLINE non-MikroTik NAS also requires a RADIUS shared secret", () => {
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "ONLINE", null)).toThrow(/ONLINE OPNSENSE NAS requires/);
    expect(() => requireOnlineNasRadiusSecret("CISCO", "ONLINE", undefined)).toThrow(/ONLINE CISCO NAS requires/);
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "ONLINE", "vendor-secret")).toThrow(/64 hexadecimal characters/);
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "ONLINE", "cd".repeat(32))).not.toThrow();
  });
});

describe("per-NAS RADIUS shared secrets", () => {
  test("accepts distinct valid per-device secrets without coupling them to a global environment secret", () => {
    process.env.NAS_RADIUS_SECRET = "ab".repeat(32);
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "cd".repeat(32))).not.toThrow();
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "ef".repeat(32))).not.toThrow();
  });

  test("still requires a strong secret for every ONLINE NAS vendor", () => {
    delete process.env.NAS_RADIUS_SECRET;
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "short")).toThrow(/64 hexadecimal characters/);
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "ONLINE", "vendor-secret")).toThrow(/64 hexadecimal characters/);
  });
});
