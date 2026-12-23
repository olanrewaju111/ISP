import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { accountingReportedAt, assembleRadiusCounterMb, ingestAccounting, radiusSourceMatches } from "@/lib/aaa/radius";

describe("RADIUS 32-bit octet and gigaword assembly", () => {
  test("combines unsigned octets and gigawords across the 4 GiB rollover", () => {
    expect(assembleRadiusCounterMb(0, 1).value).toBe(4096);
    expect(assembleRadiusCounterMb(0xffffffff, 0).value).toBeCloseTo(4096, 3);
  });

  test("preserves an omitted counter instead of coercing it to zero", () => {
    expect(assembleRadiusCounterMb()).toEqual({});
  });

  test("rejects malformed unsigned 32-bit attributes", () => {
    expect(assembleRadiusCounterMb(-1, 0).anomaly).toBe("COUNTER_INVALID");
    expect(assembleRadiusCounterMb(0x100000000, 0).anomaly).toBe("COUNTER_INVALID");
    expect(assembleRadiusCounterMb(0, 0x100000000).anomaly).toBe("COUNTER_INVALID");
  });

  test("rejects implausible gigaword inflation without clamping or charging it", () => {
    expect(assembleRadiusCounterMb(0, 2_000_000_000).anomaly).toBe("COUNTER_IMPLAUSIBLE");
  });
});

describe("RADIUS accounting timestamp validation", () => {
  test("rejects invalid session time and delay before NAS/database lookup", async () => {
    const base = { statusType: "INTERIM" as const, sessionKey: "invalid-time", userName: "x", nasIdentifier: "NAS-X" };
    expect(await ingestAccounting({ ...base, sessionTimeSec: -1 })).toEqual({ processed: false, anomaly: "SESSION_TIME_INVALID" });
    expect(await ingestAccounting({ ...base, sessionTimeSec: Number.POSITIVE_INFINITY })).toEqual({ processed: false, anomaly: "SESSION_TIME_INVALID" });
    expect(await ingestAccounting({ ...base, acctDelayTimeSec: 4294967296 })).toEqual({ processed: false, anomaly: "ACCT_DELAY_INVALID" });
  });
});

describe("RADIUS observed NAS source IP binding", () => {
  test("accepts the exact registered IPv4 source", () => {
    expect(radiusSourceMatches("10.22.32.1", "10.22.32.1", true)).toBe(true);
  });

  test("rejects a different source even when NAS-Identifier is valid", () => {
    expect(radiusSourceMatches("10.22.32.1", "10.22.32.2", true)).toBe(false);
  });

  test("rejects missing observed source in production mode", () => {
    expect(radiusSourceMatches("10.22.32.1", undefined, true)).toBe(false);
  });

  test("allows missing observed source only when explicitly optional for isolated development tests", () => {
    expect(radiusSourceMatches("10.22.32.1", undefined, false)).toBe(true);
  });

  test("rejects ports, whitespace and bracketed representations", () => {
    expect(radiusSourceMatches("10.22.32.1", "10.22.32.1:1812", true)).toBe(false);
    expect(radiusSourceMatches("10.22.32.1", " 10.22.32.1 ", true)).toBe(false);
    expect(radiusSourceMatches("10.22.32.1", "[10.22.32.1]", true)).toBe(false);
  });

  test("rejects IPv4-mapped and native IPv6 because current RADIUS binding is IPv4-only", () => {
    expect(radiusSourceMatches("10.22.32.1", "::ffff:10.22.32.1", true)).toBe(false);
    expect(radiusSourceMatches("2001:db8::1", "2001:db8::1", true)).toBe(false);
  });

  test("FreeRADIUS REST payloads forward the daemon-observed packet source for both AAA paths", () => {
    const config = readFileSync("infra/freeradius/etc/mods-enabled/rest", "utf8");
    expect(config).toContain('"radiusSourceIp":"%{Packet-Src-IP-Address}"');
    expect(config.match(/radiusSourceIp/g)?.length).toBe(2);
    expect(config).toContain('"nasIp":"%{NAS-IP-Address}"');
    expect(config).toContain('"acctDelayTimeSec":"%{Acct-Delay-Time}"');
    expect(config).toContain('"inputGigawords":"%{Acct-Input-Gigawords}"');
    expect(config).toContain('"outputGigawords":"%{Acct-Output-Gigawords}"');
  });
});

describe("RADIUS accounting event timestamps", () => {
  test("subtracts Acct-Delay-Time from packet receipt time", () => {
    const received = new Date("2026-12-23T12:00:00.000Z");
    expect(accountingReportedAt(received, 7).toISOString()).toBe("2026-12-23T11:59:53.000Z");
  });

  test("uses receive time for negative or excessive Acct-Delay-Time values", () => {
    const received = new Date("2026-12-23T12:00:00.000Z");
    expect(accountingReportedAt(received, -1).toISOString()).toBe(received.toISOString());
    expect(accountingReportedAt(received, 999999).toISOString()).toBe(new Date(received.getTime() - 86400 * 1000).toISOString());
  });
});
