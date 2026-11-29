// Unit tests — data-rollover engine pure logic (src/lib/rollover.ts).
// Locks the behaviour the ROL-* rule checks exercise end-to-end, at unit level:
// cycle derivation, the hard-exclusion gate (free/promotional/unlimited/bonus/
// complimentary/reward/bundle/allocation), pool accounting and bankable maths.
// DB-touching paths (bankCycleRollover, runRolloverSweep) stay covered by the
// integration rules suite (bun scripts/dev/verify-implemented-rules.ts).
import { describe, expect, test } from "bun:test";
import {
  activeRolloverMb,
  bankableUnusedMb,
  baseUsedMb,
  billingCycleOf,
  remainingMb,
  rolloverEligibility,
  type RolloverEligibilityInput,
} from "@/lib/rollover";

const T0 = new Date("2026-11-19T12:00:00Z");
const D = 864e5;

const eligibleProduct = { category: "FIXED_DATA", rolloverEnabled: true, retailPrice: 5000, dataAllowanceMb: 10240 };
function sub(over: Partial<RolloverEligibilityInput> = {}): RolloverEligibilityInput {
  return { source: "WALLET", priceAtPurchase: 5000, dataAllowanceMb: 10240, product: eligibleProduct, ...over };
}

describe("billingCycleOf", () => {
  test("explicit field wins", () => {
    expect(billingCycleOf({ billingCycle: "WEEKLY", validityDays: 30 })).toBe("WEEKLY");
  });
  test("derived from validity hours", () => {
    expect(billingCycleOf({ validityHours: 24 })).toBe("DAILY");
    expect(billingCycleOf({ validityHours: 24 * 7 })).toBe("WEEKLY");
    expect(billingCycleOf({ validityHours: 24 * 30 })).toBe("MONTHLY");
  });
  test("derived from validity days", () => {
    expect(billingCycleOf({ validityDays: 1 })).toBe("DAILY");
    expect(billingCycleOf({ validityDays: 7 })).toBe("WEEKLY");
    expect(billingCycleOf({ validityDays: 30 })).toBe("MONTHLY");
  });
});

describe("rolloverEligibility — hard exclusions", () => {
  test("eligible paid fixed-allowance plan", () => {
    expect(rolloverEligibility(sub())).toEqual({ eligible: true });
  });
  test("free plan (retail price 0)", () => {
    expect(rolloverEligibility(sub({ product: { ...eligibleProduct, retailPrice: 0 } }))).toEqual({ eligible: false, reason: "FREE_PLAN" });
    expect(rolloverEligibility(sub({ priceAtPurchase: 0 }))).toEqual({ eligible: false, reason: "FREE_PLAN" });
  });
  test("promotional / complimentary / unlimited categories", () => {
    for (const category of ["PROMOTIONAL", "COMPLIMENTARY", "UNLIMITED"]) {
      const r = rolloverEligibility(sub({ product: { ...eligibleProduct, category } }));
      expect(r).toEqual({ eligible: false, reason: `CATEGORY_${category}` });
    }
  });
  test("promotion / complimentary / admin-grant sources (bonus, reward, allocation)", () => {
    for (const source of ["PROMOTION", "COMPLIMENTARY", "ADMIN_GRANT"]) {
      const r = rolloverEligibility(sub({ source }));
      expect(r).toEqual({ eligible: false, reason: `SOURCE_${source}` });
    }
  });
  test("unlimited allowance (null) never banks — exclusion fires when no fixed allowance exists on either side", () => {
    expect(rolloverEligibility(sub({ dataAllowanceMb: null, product: { ...eligibleProduct, dataAllowanceMb: null } }))).toEqual({ eligible: false, reason: "UNLIMITED_ALLOWANCE" });
    // First non-null wins: a subscription sold with a fixed allowance stays bankable
    // even if the product catalogue row loses its allowance, and vice versa.
    expect(rolloverEligibility(sub({ dataAllowanceMb: null })).eligible).toBe(true);
    expect(rolloverEligibility(sub({ product: { ...eligibleProduct, dataAllowanceMb: null } })).eligible).toBe(true);
  });
  test("plan flag off disables even eligible-looking plans", () => {
    expect(rolloverEligibility(sub({ product: { ...eligibleProduct, rolloverEnabled: false } }))).toEqual({ eligible: false, reason: "ROLLOVER_DISABLED" });
  });
  test("exclusion order: category gate wins before flag evaluation", () => {
    const r = rolloverEligibility(sub({ source: "ADMIN_GRANT", product: { ...eligibleProduct, category: "PROMOTIONAL", rolloverEnabled: false } }));
    expect(r.reason).toBe("CATEGORY_PROMOTIONAL");
  });
});

describe("pool accounting", () => {
  test("active pool zero once the grace deadline passes", () => {
    const s = { rolloverMb: 1024, rolloverUsedMb: 100, rolloverExpiresAt: new Date(T0.getTime() + 2 * D) };
    expect(activeRolloverMb(s, T0)).toBe(924);
    expect(activeRolloverMb(s, new Date(T0.getTime() + 2 * D + 1))).toBe(0);
    expect(activeRolloverMb({ rolloverMb: 1024, rolloverUsedMb: 0, rolloverExpiresAt: null }, T0)).toBe(0);
  });
  test("paid-allowance consumption excludes pool-covered usage", () => {
    expect(baseUsedMb({ dataUsedMb: 1500, rolloverUsedMb: 1024 })).toBe(476);
    expect(baseUsedMb({ dataUsedMb: 500, rolloverUsedMb: 1024 })).toBe(0);
  });
  test("remaining = unused paid allowance + active pool", () => {
    const s = { dataAllowanceMb: 3072, dataUsedMb: 1500, rolloverMb: 1024, rolloverUsedMb: 1024, rolloverExpiresAt: new Date(T0.getTime() + D) };
    expect(remainingMb(s, T0)).toBe(2596); // 3072 - 476 paid-remaining + 0 pool
  });
  test("bankable = unused paid allowance + still-active carried pool", () => {
    const s = { dataAllowanceMb: 3072, dataUsedMb: 1500, rolloverMb: 1024, rolloverUsedMb: 200, rolloverExpiresAt: new Date(T0.getTime() + D) };
    expect(bankableUnusedMb(s, T0)).toBe(2596); // 2596 base + 824 carried
  });
  test("pool can never inflate past zero on negative drift", () => {
    const s = { dataAllowanceMb: 100, dataUsedMb: 5000, rolloverMb: 0, rolloverUsedMb: 0, rolloverExpiresAt: null };
    expect(remainingMb(s, T0)).toBe(0);
    expect(bankableUnusedMb(s, T0)).toBe(0);
  });
});
