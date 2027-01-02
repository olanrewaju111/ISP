// Unit tests — real captive portal hot-path logic (FR-RAD-002 voucher path,
// BR-012/BR-015 redemption discipline, NAS hand-back adapters).
// The connect ORCHESTRATION (db) is verified live in Runbook §21 — walk-in
// provisioning, redemption and the RADIUS wire check. Everything pure enough
// to break silently is pinned here: MAC canonicalisation, the lifecycle
// classifier that decides "explain it" vs "activate it", the NAS redirect
// builders (a malformed hand-back URL strands the visitor on the portal with
// an active code and no internet), and the public plan-board projection.
import { test, expect, describe } from "bun:test";
import {
  normalizeMac, macIdentityVariants, deviceIdentity, safeDst, buildNasRedirect, chilliHandbackTrusted,
  getHotspotAuthMethod, getHotspotHttpsLoginUrl, selectHotspotAuthMethod,
  classifyVoucher, connectMessage, planBoardRow, voucherDeviceMatches,
} from "../../../src/lib/hotspot";

describe("normalizeMac", () => {
  test("canonicalises every NAS dialect to AA:BB:CC:DD:EE:FF", () => {
    expect(normalizeMac("aa:bb:cc:dd:ee:ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("AA-BB-CC-DD-EE-FF")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("aa.bb.cc.dd.ee.ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("aabbccddeeff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac(" aabb.ccdd.eeff ")).toBe("AA:BB:CC:DD:EE:FF");
  });
  test("rejects junk shapes instead of provisioning an unidentifiable device", () => {
    expect(normalizeMac(null)).toBeNull();
    expect(normalizeMac("")).toBeNull();
    expect(normalizeMac("not-a-mac")).toBeNull();
    expect(normalizeMac("aabbccddeee")).toBeNull(); // 11 nibbles
    expect(normalizeMac("zzbbccddeeff")).toBeNull();
  });
});


describe("macIdentityVariants", () => {
  test("covers canonical, compact, hyphenated and dotted legacy spellings case-insensitively", () => {
    expect(macIdentityVariants("aa:bb:cc:dd:ee:ff")).toEqual([
      "AA:BB:CC:DD:EE:FF", "aa:bb:cc:dd:ee:ff", "AABBCCDDEEFF", "aabbccddeeff",
      "AA-BB-CC-DD-EE-FF", "aa-bb-cc-dd-ee-ff",
      "AA.BB.CC.DD.EE.FF", "aa.bb.cc.dd.ee.ff",
      "AABB.CCDD.EEFF", "aabb.ccdd.eeff",
    ]);
  });
  test("rejects malformed identities without generating broad database candidates", () => {
    expect(macIdentityVariants("not-a-mac")).toEqual([]);
    expect(macIdentityVariants(null)).toEqual([]);
  });
});

describe("deviceIdentity", () => {
  test("MAC wins when the NAS supplied one", () => {
    expect(deviceIdentity("aa-bb-cc-dd-ee-ff", "10.5.50.23")).toBe("AA:BB:CC:DD:EE:FF");
  });
  test("falls back to the client IP (direct portal visit without NAS params)", () => {
    expect(deviceIdentity(null, "10.5.50.23")).toBe("IP-10.5.50.23");
    expect(deviceIdentity("", "fd00::1234")).toBe("IP-fd00::1234");
  });
  test("last resort is an opaque random portal id, never junk text", () => {
    const id = deviceIdentity(null, null);
    expect(id).toMatch(/^PORTAL-[0-9A-F]{8}$/);
    expect(deviceIdentity("junk", ";;drop table")).toMatch(/^PORTAL-/); // injection-ish ip rejected
  });
});

describe("safeDst", () => {
  test("keeps http(s) targets so the visitor returns to her original page", () => {
    expect(safeDst("http://example.com/a?b=1")).toBe("http://example.com/a?b=1");
    expect(safeDst("https://portal.heedfx.ng/status")).toBe("https://portal.heedfx.ng/status");
  });
  test("never lets a code-shaped URL smuggle a script through the NAS hand-back", () => {
    expect(safeDst("javascript:alert(1)")).toBeNull();
    expect(safeDst("data:text/html,<script>")).toBeNull();
    expect(safeDst("  javascript:alert(1)")).toBeNull();
    expect(safeDst(null)).toBeNull();
  });
  test("caps length — NAS login URLs have practical limits", () => {
    expect(safeDst(`http://x.com/${"a".repeat(600)}`)).toHaveLength(512);
  });
});

describe("chilliHandbackTrusted — browser-supplied controller address", () => {
  test("accepts only an exact registered IPv4 hotspot/controller address", () => {
    expect(chilliHandbackTrusted("10.5.50.1", ["10.5.50.1"], "3990")).toBe(true);
    expect(chilliHandbackTrusted("10.5.50.1", ["10.5.50.2", "10.5.50.1"], "3990")).toBe(true);
  });
  test("rejects arbitrary private, loopback, link-local, public and malformed destinations", () => {
    for (const ip of ["10.5.50.99", "192.168.1.1", "172.16.0.1", "127.0.0.1", "169.254.1.1", "8.8.8.8", "not-an-ip", "::1"]) {
      expect(chilliHandbackTrusted(ip, ["10.5.50.1"], "3990")).toBe(false);
    }
  });
  test("rejects alternate ports even when the controller IP is registered", () => {
    for (const port of ["22", "80", "443", "8728", "8729", "3991", "99999", "0"]) {
      expect(chilliHandbackTrusted("10.5.50.1", ["10.5.50.1"], port)).toBe(false);
    }
  });
  test("does not treat an empty allowlist as permission to target every private host", () => {
    expect(chilliHandbackTrusted("10.5.50.1", [], "3990")).toBe(false);
  });
});

describe("buildNasRedirect", () => {
  const code = "HFXV-1234-ABCD-5678";
  test("CoovaChilli: browser UAM endpoint must match the selected NAS registered IP/port", () => {
    const r = buildNasRedirect({ code, nasIpAddress: "10.5.50.1", uamip: "10.5.50.1", uamport: "3990", dst: "http://example.com/x" });
    expect(r.adapter).toBe("CHILLI");
    expect(r.url).toBe(`http://10.5.50.1:3990/logon?username=${encodeURIComponent(code)}&password=${encodeURIComponent(code)}`);
  });
  test("CoovaChilli: arbitrary UAM ports never receive voucher credentials", () => {
    for (const uamport of ["22", "80", "443", "8728", "8729", "3991", "0", "99999"]) {
      const r = buildNasRedirect({ code, nasIpAddress: "10.10.4.1", uamip: "10.5.50.1", uamport });
      expect(r.adapter).toBe("MIKROTIK");
      expect(r.url).not.toContain("username=");
      expect(r.url).not.toContain("password=");
    }
  });
  test("CoovaChilli: custom port is accepted only when registered with the same NAS IP", () => {
    const allowed = buildNasRedirect({ code, nasIpAddress: "10.5.50.1:8080", uamip: "10.5.50.1", uamport: "8080" });
    expect(allowed.adapter).toBe("CHILLI");
    expect(allowed.url).toContain("http://10.5.50.1:8080/logon?");
    const wrongPort = buildNasRedirect({ code, nasIpAddress: "10.5.50.1:8080", uamip: "10.5.50.1", uamport: "3990" });
    expect(wrongPort.adapter).toBe("MIKROTIK");
    expect(wrongPort.url).not.toContain("username=");
    const wrongIp = buildNasRedirect({ code, nasIpAddress: "10.10.4.1", uamip: "10.5.50.1", uamport: "3990" });
    expect(wrongIp.adapter).toBe("MIKROTIK");
    expect(wrongIp.url).not.toContain("username=");
  });
  test("MikroTik: trusted login endpoint contains no voucher credentials, dst preserved + popup", () => {
    const r = buildNasRedirect({ code, nasIpAddress: "10.10.4.1", dst: "http://example.com/a b?c=1&d=2" });
    expect(r.adapter).toBe("MIKROTIK");
    expect(r.url).toContain("http://10.10.4.1/login?");
    expect(r.url).not.toContain("username=");
    expect(r.url).not.toContain("password=");
    expect(r.url).not.toContain(code);
    expect(r.url).toContain(`dst=${new URLSearchParams({ dst: "http://example.com/a b?c=1&d=2" }).toString().slice(4)}`);
    expect(r.url).toContain("popup=true");
  });
  test("internal myWorldConnect hostname is accepted with and without an explicit port", () => {
    const defaultPort = buildNasRedirect({ code, nasIpAddress: "nas-epe-01.int.heedfx.com" });
    expect(defaultPort.adapter).toBe("MIKROTIK");
    expect(defaultPort.url?.startsWith("http://nas-epe-01.int.heedfx.com/login?")).toBe(true);

    const customPort = buildNasRedirect({ code, nasIpAddress: "nas-epe-01.int.heedfx.com:8088" });
    expect(customPort.adapter).toBe("MIKROTIK");
    expect(customPort.url?.startsWith("http://nas-epe-01.int.heedfx.com:8088/login?")).toBe(true);
  });
  test("external hostnames and malformed internal labels are rejected", () => {
    for (const host of ["nas.example.com", "nas..int.heedfx.com", "-nas.int.heedfx.com", "nas.int.heedfx.com:99999"]) {
      expect(buildNasRedirect({ code, nasIpAddress: host }).adapter).toBe("NONE");
    }
  });
  test("hostile dst is dropped from the MikroTik hand-back, login itself still proceeds", () => {
    const r = buildNasRedirect({ code, nasIpAddress: "10.10.4.1", dst: "javascript:alert(1)" });
    expect(r.adapter).toBe("MIKROTIK");
    expect(r.url).not.toContain("javascript");
  });
  test("bench NAS on a nonstandard HTTP port (host:port on the row) keeps the port in the hand-back", () => {
    const r = buildNasRedirect({ code, nasIpAddress: "127.0.0.1:8080", dst: "http://example.com/" });
    expect(r.adapter).toBe("MIKROTIK");
    expect(r.url.startsWith("http://127.0.0.1:8080/login?")).toBe(true);
    expect(r.url).not.toContain("username=");
    expect(r.url).not.toContain("password=");
    expect(r.url).not.toContain(code);
  });
  test("loopback hotspot endpoints are rejected in production", () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(buildNasRedirect({ code, nasIpAddress: "127.0.0.1:8080" }).adapter).toBe("NONE");
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
  test("a host:port row is still a MIKROTIK adapter — port stripping or adapter downgrade would strand the visitor", () => {
    const r = buildNasRedirect({ code, nasIpAddress: "192.168.88.1:64873" });
    expect(r.adapter).toBe("MIKROTIK");
    expect(r.url.startsWith("http://192.168.88.1:64873/login?")).toBe(true);
  });
  test("lab / direct visit without NAS params: no redirect, the receipt stands alone", () => {
    expect(buildNasRedirect({ code }).adapter).toBe("NONE");
    expect(buildNasRedirect({ code, nasIpAddress: "not-an-ip" }).adapter).toBe("NONE");
  });  test("public NAS login targets are rejected to prevent browser hand-back to internet hosts", () => {
    expect(buildNasRedirect({ code, nasIpAddress: "203.0.113.8" }).adapter).toBe("NONE");
    expect(buildNasRedirect({ code, nasIpAddress: "10.999.1.1" }).adapter).toBe("NONE");
  });
});

describe("classifyVoucher", () => {
  const T = (mins = 60) => new Date(Date.now() + mins * 60_000);
  const shape = (over: Partial<Parameters<typeof classifyVoucher>[0]> = {}) => ({
    status: "SOLD", expiresAt: T(), subscription: null, ...over,
  });

  test("sold codes redeem now", () => {
    for (const status of ["PURCHASED", "SOLD", "ASSIGNED"]) {
      expect(classifyVoucher(shape({ status })).outcome).toBe("REDEEM");
    }
  });
  test("redeemed + live subscription with remaining data = reconnect, never a second redemption", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "ACTIVE", expiryTime: T(), remainingMb: 512 } })).outcome).toBe("RECONNECT");
  });
  test("redeemed + live subscription with zero data balance is refused, not reconnected", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "ACTIVE", expiryTime: T(), remainingMb: 0 } })).outcome).toBe("SUBSCRIPTION_EXHAUSTED");
    expect(connectMessage("SUBSCRIPTION_EXHAUSTED")).toMatch(/data allowance has been used up/);
  });
  test("unlimited redeemed subscription may reconnect while its time validity remains live", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "ACTIVE", expiryTime: T(), remainingMb: null } })).outcome).toBe("RECONNECT");
  });
  test("active subscription with no fixed expiry remains reconnectable", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "ACTIVE", expiryTime: null, remainingMb: 1024 } })).outcome).toBe("RECONNECT");
  });
  test("redeemed + active non-expiring subscription remains reconnectable", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "ACTIVE", expiryTime: null } })).outcome).toBe("RECONNECT");
  });
  test("redeemed but plan ended — explained message, never a silent success", () => {
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: { status: "EXPIRED", expiryTime: new Date(Date.now() - 60_000) } })).outcome).toBe("SUBSCRIPTION_ENDED");
    expect(classifyVoucher(shape({ status: "REDEEMED", subscription: null })).outcome).toBe("SUBSCRIPTION_ENDED");
    expect(connectMessage("SUBSCRIPTION_ENDED")).toMatch(/plan has ended/);
  });
  test("unsold central stock cannot be redeemed on the portal (BR-012: sold before redeemed)", () => {
    for (const status of ["AVAILABLE", "RESERVED", "GENERATED"]) {
      expect(classifyVoucher(shape({ status })).outcome).toBe("NOT_SOLD_YET");
    }
  });
  test("expired and revoked codes are distinct, user-facing outcomes", () => {
    expect(classifyVoucher(shape({ status: "EXPIRED", expiresAt: new Date(Date.now() - 60_000) })).outcome).toBe("CODE_EXPIRED");
    expect(classifyVoucher(shape({ status: "SOLD", expiresAt: new Date(Date.now() - 60_000) })).outcome).toBe("CODE_EXPIRED");
    expect(classifyVoucher(shape({ status: "REVOKED" })).outcome).toBe("CODE_REVOKED");
    expect(classifyVoucher(shape({ status: "CANCELLED" })).outcome).toBe("CODE_REVOKED");
  });
});

describe("planBoardRow — public projection", () => {
  test("retail-only projection: kbps→Mbps, Mb→GB, human validity", () => {
    const row = planBoardRow({
      code: "PRD-DAY-PASS", name: "Day Pass 24h", category: "TIME_BASED",
      retailPrice: 50_000, downloadKbps: 10_240, uploadKbps: 4_096,
      dataAllowanceMb: null, validityDays: null, validityHours: 24, billingCycle: null,
    });
    expect(row).toEqual({
      code: "PRD-DAY-PASS", name: "Day Pass 24h", category: "TIME_BASED",
      priceNaira: 500, speedDownMbps: 10, speedUpMbps: 4,
      dataGb: null, validityLabel: "24h access",
      // SOCIAL bundle disclosure fields — absent (non-social) on ordinary plans
      isSocial: false, apps: [],
    });
  });
  test("day plans and cycle fallbacks label sensibly; allowance converts to GB", () => {
    expect(planBoardRow({ code: "x", name: "Weekly Surf", category: "FIXED_DATA", retailPrice: 200_000, downloadKbps: 15_360, uploadKbps: 8_192, dataAllowanceMb: 15_360, validityDays: 7, validityHours: null, billingCycle: null }).validityLabel).toBe("7-day plan");
    expect(planBoardRow({ code: "x", name: "Flex Fiber", category: "FIXED_DATA", retailPrice: 550_000, downloadKbps: 20_480, uploadKbps: 10_240, dataAllowanceMb: 30_720, validityDays: null, validityHours: null, billingCycle: "MONTHLY" }).validityLabel).toBe("monthly plan");
    expect(planBoardRow({ code: "x", name: "Flex Fiber", category: "FIXED_DATA", retailPrice: 550_000, downloadKbps: null, uploadKbps: null, dataAllowanceMb: 30_720, validityDays: null, validityHours: null, billingCycle: null }).dataGb).toBe(30);
  });
});

describe("voucherDeviceMatches — BR-016 device binding", () => {
  test("the SAME device reconnects across every MAC dialect", () => {
    expect(voucherDeviceMatches("AA:BB:CC:DD:EE:F0", "AA:BB:CC:DD:EE:F0")).toBe(true);
    expect(voucherDeviceMatches("aa-bb-cc-dd-ee-f0", "AA:BB:CC:DD:EE:F0")).toBe(true);
    expect(voucherDeviceMatches("aabb.ccdd.eef0", "AA:BB:CC:DD:EE:F0")).toBe(true);
    expect(voucherDeviceMatches("AABBCCDDEEF0", "AA:BB:CC:DD:EE:F0")).toBe(true);
  });
  test("a DIFFERENT device never matches — the pick-up-the-paper case", () => {
    expect(voucherDeviceMatches("AA:BB:CC:DD:EE:F1", "AA:BB:CC:DD:EE:F0")).toBe(false);
    expect(voucherDeviceMatches("AA-BB-CC-DD-EE-F1", "AA:BB:CC:DD:EE:F0")).toBe(false);
  });
  test("IP-only identities never prove device possession, even when identical", () => {
    expect(voucherDeviceMatches("IP-10.5.50.23", "IP-10.5.50.23")).toBe(false);
    expect(voucherDeviceMatches("IP-10.5.50.24", "IP-10.5.50.23")).toBe(false);
    expect(voucherDeviceMatches("IP-10.5.50.23", "AA:BB:CC:DD:EE:F0")).toBe(false);
    expect(voucherDeviceMatches("AA:BB:CC:DD:EE:F0", "IP-10.5.50.23")).toBe(false);
  });
  test("unverifiable devices (IP fallback, random portal id) cannot ride a MAC-bound code", () => {
    expect(voucherDeviceMatches("PORTAL-9F3C21AB", "AA:BB:CC:DD:EE:F0")).toBe(false);
  });
  test("a PORTAL-random bound identity fails closed because it is not device proof", () => {
    expect(voucherDeviceMatches("anything-at-all", "PORTAL-9F3C21AB")).toBe(false);
    expect(voucherDeviceMatches("PORTAL-9F3C21AB", "PORTAL-9F3C21AB")).toBe(false);
  });
  test("DEVICE_MISMATCH explains the one-code-one-device rule", () => {
    const msg = connectMessage("DEVICE_MISMATCH");
    expect(msg).toContain("already active on the device that first used it");
    expect(msg).toContain("buy a new code from any myWorldConnect agent");
  });
});

describe("hotspot authentication policy", () => {
  test("defaults to the backwards-compatible HTTP-CHAP policy", () => {
    expect(getHotspotAuthMethod(undefined)).toBe("http-chap");
  });
  test("accepts each explicit policy and rejects unknown values", () => {
    expect(getHotspotAuthMethod("https-pap")).toBe("https-pap");
    expect(getHotspotAuthMethod("http-chap")).toBe("http-chap");
    expect(getHotspotAuthMethod("both")).toBe("both");
    expect(() => getHotspotAuthMethod("pap")).toThrow(/HOTSPOT_AUTH_METHOD/);
  });
  test("HTTPS-PAP does not require CHAP challenge parameters", () => {
    expect(selectHotspotAuthMethod({ policy: "https-pap" })).toBe("https-pap");
  });
  test("HTTP-CHAP requires a well-formed challenge and identifier", () => {
    expect(selectHotspotAuthMethod({ policy: "http-chap", chapIdHex: "01", chapChallengeHex: "ab".repeat(16) })).toBe("http-chap");
    expect(() => selectHotspotAuthMethod({ policy: "http-chap" })).toThrow(/CHAP challenge/);
    expect(() => selectHotspotAuthMethod({ policy: "http-chap", chapIdHex: "1", chapChallengeHex: "ab".repeat(16) })).toThrow(/CHAP challenge/);
  });
  test("both prefers CHAP when valid and safely falls back to HTTPS-PAP", () => {
    expect(selectHotspotAuthMethod({ policy: "both", chapIdHex: "01", chapChallengeHex: "ab".repeat(16) })).toBe("http-chap");
    expect(selectHotspotAuthMethod({ policy: "both" })).toBe("https-pap");
  });
});

describe("trusted HTTPS PAP login endpoint", () => {
  test("accepts a configured internal HTTPS RouterOS login endpoint", () => {
    expect(getHotspotHttpsLoginUrl("https://gateway.int.heedfx.com/login")).toBe("https://gateway.int.heedfx.com/login");
    expect(getHotspotHttpsLoginUrl("https://gateway.int.heedfx.com/login", "gateway.int.heedfx.com")).toBe("https://gateway.int.heedfx.com/login");
    expect(() => getHotspotHttpsLoginUrl("https://gateway.int.heedfx.com/login", "other-nas.int.heedfx.com")).toThrow(/selected NAS/);
  });
  test("rejects HTTP, external hosts, alternate paths and credential-bearing URLs", () => {
    for (const value of [
      "http://gateway.int.heedfx.com/login",
      "https://example.com/login",
      "https://gateway.int.heedfx.com/admin",
      "https://user:pass@gateway.int.heedfx.com/login",
      "https://gateway.int.heedfx.com/login?next=https://example.com",
      "https://gateway.int.heedfx.com:8443/login",
    ]) expect(() => getHotspotHttpsLoginUrl(value)).toThrow();
  });
  test("requires explicit configuration when HTTPS-PAP is selected", () => {
    expect(() => getHotspotHttpsLoginUrl("")).toThrow(/required/);
  });
});
