import { afterEach, describe, expect, test } from "bun:test";
import { requireOnlineNasNotBench, requireOnlineNasPrivateSource, requireOnlineNasRadiusSecret, validateAdapterBaseUri, validateHotspotAddress, validateNasIpAddress } from "@/app/api/network/route";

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

describe("online NAS source and role gates", () => {
  test("ONLINE NAS source must be a usable private IPv4 address", () => {
    expect(() => requireOnlineNasPrivateSource("ONLINE", "10.22.32.1")).not.toThrow();
    expect(() => requireOnlineNasPrivateSource("ONLINE", "172.16.1.10")).not.toThrow();
    expect(() => requireOnlineNasPrivateSource("ONLINE", "192.168.88.1")).not.toThrow();
    for (const ip of ["8.8.8.8", "127.0.0.1", "169.254.1.1", "100.64.1.1", "0.0.0.0"]) {
      expect(() => requireOnlineNasPrivateSource("ONLINE", ip)).toThrow(/RFC1918 private IPv4/);
    }
    expect(() => requireOnlineNasPrivateSource("OFFLINE", "8.8.8.8")).not.toThrow();
  });

  test("bench/simulator capability cannot be enabled as an ONLINE NAS", () => {
    expect(() => requireOnlineNasNotBench("ONLINE", { benchSim: true })).toThrow(/Bench\/simulator/);
    expect(() => requireOnlineNasNotBench("ONLINE", '{"benchSim":true}')).toThrow(/Bench\/simulator/);
    expect(() => requireOnlineNasNotBench("ONLINE", "not-json")).toThrow(/valid JSON object/);
    expect(() => requireOnlineNasNotBench("ONLINE", { benchSim: false })).not.toThrow();
    expect(() => requireOnlineNasNotBench("OFFLINE", { benchSim: true })).not.toThrow();
  });
});

describe("client-facing HotSpot endpoint validation", () => {
  test("accepts usable RFC1918 IPv4 addresses and internal myWorldConnect hostnames", () => {
    expect(validateHotspotAddress("10.32.0.1")).toBe("10.32.0.1");
    expect(validateHotspotAddress("192.168.88.1:8080")).toBe("192.168.88.1:8080");
    expect(validateHotspotAddress("nas-epe-01.int.myworldconnect.com:8088")).toBe("nas-epe-01.int.myworldconnect.com:8088");
  });

  test("rejects public, loopback, link-local, network and broadcast endpoints", () => {
    for (const value of ["8.8.8.8", "127.0.0.1", "169.254.1.1", "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.0", "192.168.255.255", "router.example.com"]) {
      expect(() => validateHotspotAddress(value)).toThrow();
    }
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

  test("rejects reuse of a platform encryption or REST secret as the NAS shared secret", () => {
    const previousRest = process.env.RADIUS_REST_SECRET;
    const previousCredentialKey = process.env.HFX_NAS_CREDENTIAL_KEY;
    process.env.RADIUS_REST_SECRET = "ab".repeat(32);
    process.env.HFX_NAS_CREDENTIAL_KEY = "cd".repeat(32);
    try {
      expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "ab".repeat(32))).toThrow(/must not be reused/);
      expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "cd".repeat(32))).toThrow(/must not be reused/);
      expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "ef".repeat(32))).not.toThrow();
    } finally {
      if (previousRest === undefined) delete process.env.RADIUS_REST_SECRET;
      else process.env.RADIUS_REST_SECRET = previousRest;
      if (previousCredentialKey === undefined) delete process.env.HFX_NAS_CREDENTIAL_KEY;
      else process.env.HFX_NAS_CREDENTIAL_KEY = previousCredentialKey;
    }
  });

  test("still requires a strong secret for every ONLINE NAS vendor", () => {
    delete process.env.NAS_RADIUS_SECRET;
    expect(() => requireOnlineNasRadiusSecret("MIKROTIK", "ONLINE", "short")).toThrow(/64 hexadecimal characters/);
    expect(() => requireOnlineNasRadiusSecret("OPNSENSE", "ONLINE", "vendor-secret")).toThrow(/64 hexadecimal characters/);
  });
});


describe("NAS RADIUS source address validation", () => {
  test("accepts only canonical RFC1918 IPv4 host addresses", () => {
    for (const ip of ["10.22.32.1", "172.16.8.1", "172.31.255.254", "192.168.88.1"]) {
      expect(validateNasIpAddress(ip)).toBe(ip);
    }
  });

  test("rejects public, loopback, link-local, CGNAT and non-host address forms", () => {
    for (const ip of [
      "8.8.8.8", "127.0.0.1", "169.254.1.1", "100.64.0.1",
      "172.15.0.1", "172.32.0.1", "192.0.2.1", "192.0.0.1",
      "10.22.32.1/32", "10.22.32.1:1812", "router.int.myworldconnect.com", "::1",
    ]) {
      expect(() => validateNasIpAddress(ip)).toThrow();
    }
  });
});
