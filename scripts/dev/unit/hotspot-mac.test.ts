import { describe, expect, test } from "bun:test";
import { normalizeHotspotClientMac } from "../../../src/lib/hotspot-mac";

describe("captive portal client MAC validation", () => {
  test("normalizes MikroTik MAC spellings without changing device identity", () => {
    expect(normalizeHotspotClientMac("aa:bb:cc:dd:ee:02")).toBe("AA:BB:CC:DD:EE:02");
    expect(normalizeHotspotClientMac("aa-bb-cc-dd-ee-02")).toBe("AA:BB:CC:DD:EE:02");
    expect(normalizeHotspotClientMac("aabb.ccdd.ee02")).toBe("AA:BB:CC:DD:EE:02");
    expect(normalizeHotspotClientMac("aabbccddeE02")).toBe("AA:BB:CC:DD:EE:02");
  });

  test("accepts locally administered unicast MACs used by mobile devices", () => {
    expect(normalizeHotspotClientMac("C2:BE:D0:6C:1E:75")).toBe("C2:BE:D0:6C:1E:75");
  });

  test("rejects missing, malformed, multicast, zero and broadcast values", () => {
    for (const value of [null, undefined, "", "unknown", "10.0.0.1", "AA:BB:CC:DD:EE", "GG:BB:CC:DD:EE:FF", "01:00:5E:00:00:01", "00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF"]) {
      expect(normalizeHotspotClientMac(value)).toBeNull();
    }
  });
});
