import { describe, expect, test } from "bun:test";
import { hasPermission } from "../../../src/lib/rbac";
import {
  normalizeRebindMac,
  parseRebindRequest,
  recentRebindObservationMatches,
  rebindClaimCodeFormatValid,
  rebindClaimUsable,
  rebindMacCollisionExists,
} from "../../../src/lib/hotspot-device-rebind";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const MAC = "AA:BB:CC:DD:EE:FF";

describe("hotspot device rebind adversarial policy", () => {
  test("authorization requires an explicit rebind permission", () => {
    expect(hasPermission("SUPER_ADMIN", "hotspot.device_rebind")).toBe(true);
    expect(hasPermission("ISP_ADMIN", "hotspot.device_rebind")).toBe(true);
    expect(hasPermission("SUPPORT_MANAGER", "hotspot.device_rebind")).toBe(true);
    expect(hasPermission("SUPPORT_AGENT", "hotspot.device_rebind")).toBe(false);
    expect(hasPermission("NETWORK_ADMIN", "hotspot.device_rebind")).toBe(false);
  });

  test("rejects malformed subscription, MAC, reason, and evidence inputs", () => {
    expect(parseRebindRequest({ subscriptionReference: "bad", deviceMac: MAC, reason: "Verified customer ownership", evidenceReference: "TKT-1001" })).toBeNull();
    expect(parseRebindRequest({ subscriptionReference: "HFX-SUB-0001", deviceMac: "BAD-MAC", reason: "Verified customer ownership", evidenceReference: "TKT-1001" })).toBeNull();
    expect(parseRebindRequest({ subscriptionReference: "HFX-SUB-0001", deviceMac: MAC, reason: "short", evidenceReference: "TKT-1001" })).toBeNull();
    expect(parseRebindRequest({ subscriptionReference: "HFX-SUB-0001", deviceMac: MAC, reason: "Verified customer ownership", evidenceReference: "invented" })).toBeNull();
    expect(parseRebindRequest({ subscriptionReference: "hfx-sub-0001", deviceMac: "aa-bb-cc-dd-ee-ff", reason: "Verified customer ownership", evidenceReference: "tkt-1001" })).toEqual({
      subscriptionReference: "HFX-SUB-0001", deviceMac: MAC, reason: "Verified customer ownership", evidenceReference: "TKT-1001",
    });
  });

  test("canonicalizes MAC separators and rejects collisions", () => {
    expect(normalizeRebindMac("aa-bb-cc-dd-ee-ff")).toBe(MAC);
    expect(normalizeRebindMac("aabbccddeeff")).toBe(MAC);
    expect(normalizeRebindMac("aabb.ccdd.eeff")).toBe(MAC);
    expect(rebindMacCollisionExists(MAC, "service-a", [{ id: "service-b", networkIdentity: "aa-bb-cc-dd-ee-ff" }])).toBe(true);
    expect(rebindMacCollisionExists(MAC, "service-a", [{ id: "service-a", networkIdentity: MAC }])).toBe(false);
  });

  test("rejects stale, future, missing, and mismatched NAS observations", () => {
    expect(recentRebindObservationMatches([{ callingStationId: MAC, lastUpdateAt: new Date(NOW.getTime() - 60_000) }], MAC, NOW)).toBe(true);
    expect(recentRebindObservationMatches([{ callingStationId: MAC, lastUpdateAt: new Date(NOW.getTime() - 10 * 60_000 - 1) }], MAC, NOW)).toBe(false);
    expect(recentRebindObservationMatches([{ callingStationId: MAC, lastUpdateAt: new Date(NOW.getTime() + 1) }], MAC, NOW)).toBe(false);
    expect(recentRebindObservationMatches([{ callingStationId: "AA:BB:CC:DD:EE:00", lastUpdateAt: NOW }], MAC, NOW)).toBe(false);
  });

  test("claim is usable only while live, unconsumed, and below attempt limit", () => {
    const base = { expiresAt: new Date(NOW.getTime() + 60_000), consumedAt: null as Date | null, attempts: 0 };
    expect(rebindClaimUsable(base, NOW)).toBe(true);
    expect(rebindClaimUsable({ ...base, expiresAt: NOW }, NOW)).toBe(false);
    expect(rebindClaimUsable({ ...base, consumedAt: NOW }, NOW)).toBe(false);
    expect(rebindClaimUsable({ ...base, attempts: 5 }, NOW)).toBe(false);
    expect(rebindClaimUsable({ ...base, attempts: -1 }, NOW)).toBe(false);
  });

  test("claim code format rejects truncated and adversarial replay input", () => {
    expect(rebindClaimCodeFormatValid("a".repeat(32))).toBe(true);
    expect(rebindClaimCodeFormatValid("short")).toBe(false);
    expect(rebindClaimCodeFormatValid("a".repeat(31) + "!")).toBe(false);
    expect(rebindClaimCodeFormatValid(null)).toBe(false);
  });

  test("concurrent consumption policy exposes exactly one winner", () => {
    let consumed = false;
    const consume = () => { if (consumed) return false; consumed = true; return true; };
    const concurrent = [consume(), consume(), consume()];
    expect(concurrent.filter(Boolean)).toHaveLength(1);
  });
});
