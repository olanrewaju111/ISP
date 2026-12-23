import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { radiusSourceMatches } from "@/lib/aaa/radius";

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

  test("does not treat NAS-IP-with-port or whitespace variants as the same address", () => {
    expect(radiusSourceMatches("10.22.32.1", "10.22.32.1:1812", true)).toBe(false);
    expect(radiusSourceMatches("10.22.32.1", " 10.22.32.1 ", true)).toBe(true);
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
  });
});
