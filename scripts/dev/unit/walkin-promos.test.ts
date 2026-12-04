// Unit tests — walk-in promos, src/lib/walkin-promos.ts.
// Covers: config parsing hardening, channel detection, discount math (PERCENT/
// FIXED + the ₦1 floor clamp), buyer-facing labels, eligibility evaluation
// (window/status/channel/plan/NAS targeting, strict-NAS), best-promo selection,
// and the discount floor constant contract.
import { test, expect, describe } from "bun:test";
import {
  WALKIN_CHANNEL,
  MIN_PROMO_PRICE_KOBO,
  walkinConfigOf,
  isWalkinPromo,
  discountKoboFor,
  finalPriceKobo,
  discountLabel,
  evaluateWalkinEligibility,
  bestWalkinPromo,
  walkinPromoBoardRow,
} from "../../../src/lib/walkin-promos";

const NOW = new Date("2026-12-04T10:00:00.000Z");
const HOUR = 3600_000;
const inWindow = { startsAt: new Date(NOW.getTime() - HOUR), endsAt: new Date(NOW.getTime() + HOUR) };

function promo(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    code: "PROMO-TEST",
    name: "Test walk-in promo",
    status: "ACTIVE",
    startsAt: inWindow.startsAt,
    endsAt: inWindow.endsAt,
    channelsJson: JSON.stringify([WALKIN_CHANNEL]),
    eligibilityJson: "{}",
    discountType: "PERCENT" as string | null,
    discountValue: 20 as number | null,
    entitlementType: "DATA",
    entitlementJson: "{}",
    maxRedemptions: null as number | null,
    allocatedCount: 0,
    budgetKobo: null as number | null,
    maxPerDevice: null as number | null,
    ...overrides,
  } as ReturnType<typeof promo>;
}

describe("walkinConfigOf", () => {
  test("parses planCodes/nasCodes uppercase-trimmed", () => {
    const cfg = walkinConfigOf(JSON.stringify({ planCodes: [" prd-day-pass ", "PRD-NIGHT"], nasCodes: ["nas-lkk-01"], customerTypes: ["HOTSPOT"] }));
    expect(cfg.planCodes).toEqual(["PRD-DAY-PASS", "PRD-NIGHT"]);
    expect(cfg.nasCodes).toEqual(["NAS-LKK-01"]);
  });
  test("hardens against garbage JSON, non-arrays and junk entries", () => {
    expect(walkinConfigOf("not-json{")).toEqual({ planCodes: [], nasCodes: [] });
    expect(walkinConfigOf(null)).toEqual({ planCodes: [], nasCodes: [] });
    expect(walkinConfigOf(JSON.stringify({ planCodes: "not-an-array", nasCodes: [42, null, "NAS-1"] }))).toEqual({ planCodes: [], nasCodes: ["NAS-1"] });
  });
});

describe("isWalkinPromo", () => {
  test("detects the WALKIN channel and hardens against garbage", () => {
    expect(isWalkinPromo(JSON.stringify([WALKIN_CHANNEL]))).toBe(true);
    expect(isWalkinPromo(JSON.stringify([]))).toBe(false);
    expect(isWalkinPromo("not-json")).toBe(false);
    expect(isWalkinPromo(null)).toBe(false);
  });
});

describe("discountKoboFor / finalPriceKobo", () => {
  test("PERCENT floors and computes exactly", () => {
    const p = promo({ discountType: "PERCENT", discountValue: 20 });
    expect(discountKoboFor(p, 20000)).toBe(4000); // ₦200 → ₦40 off
    expect(finalPriceKobo(p, 20000)).toBe(16000);
  });
  test("PERCENT fraction floors toward the buyer (odd kobo)", () => {
    const p = promo({ discountType: "PERCENT", discountValue: 33 });
    expect(discountKoboFor(p, 1001)).toBe(330); // 330.33 floors to 330
  });
  test("FIXED subtracts kobo", () => {
    const p = promo({ discountType: "FIXED", discountValue: 15000 });
    expect(discountKoboFor(p, 20000)).toBe(15000);
    expect(finalPriceKobo(p, 20000)).toBe(5000);
  });
  test("a FIXED discount larger than retail clamps to the ₦1 floor", () => {
    const p = promo({ discountType: "FIXED", discountValue: 50000 });
    expect(discountKoboFor(p, 20000)).toBe(20000 - MIN_PROMO_PRICE_KOBO);
    expect(finalPriceKobo(p, 20000)).toBe(MIN_PROMO_PRICE_KOBO);
  });
  test("plans priced at the floor get no discount", () => {
    const p = promo({ discountType: "PERCENT", discountValue: 50 });
    expect(discountKoboFor(p, MIN_PROMO_PRICE_KOBO)).toBe(0);
    expect(discountKoboFor(p, 50)).toBe(0);
  });
  test("no discount config → zero discount at retail", () => {
    const p = promo({ discountType: null, discountValue: null });
    expect(discountKoboFor(p, 20000)).toBe(0);
    expect(finalPriceKobo(p, 20000)).toBe(20000);
  });
});

describe("discountLabel", () => {
  test("percent and fixed labels", () => {
    expect(discountLabel(promo({ discountType: "PERCENT", discountValue: 25 }))).toBe("25% off");
    expect(discountLabel(promo({ discountType: "FIXED", discountValue: 15000 }))).toBe("₦150 off");
  });
  test("bonus-only promos have no discount label", () => {
    expect(discountLabel(promo({ discountType: null, discountValue: null }))).toBe(null);
    expect(discountLabel(promo({ discountType: "PERCENT", discountValue: 0 }))).toBe(null);
  });
});

describe("evaluateWalkinEligibility", () => {
  const base = {
    status: "ACTIVE",
    startsAt: inWindow.startsAt,
    endsAt: inWindow.endsAt,
    channelsJson: JSON.stringify([WALKIN_CHANNEL]),
    config: { planCodes: [] as string[], nasCodes: [] as string[] },
  };
  const attempt = { now: NOW, planCode: "PRD-DAY-PASS", nasCode: "NAS-1", deviceIdentity: "AA:BB:CC:DD:EE:FF" };

  test("active, in-window, targeted pass", () => {
    expect(evaluateWalkinEligibility(base, attempt)).toEqual({ ok: true });
  });
  test("non-walkin channel rejected", () => {
    expect(evaluateWalkinEligibility({ ...base, channelsJson: "[]" }, attempt)).toEqual({ ok: false, reason: "NOT_WALKIN_PROMO" });
  });
  test("status and window gates", () => {
    expect(evaluateWalkinEligibility({ ...base, status: "PAUSED" }, attempt).ok).toBe(false);
    expect(evaluateWalkinEligibility({ ...base, startsAt: new Date(NOW.getTime() + 1000) }, attempt).ok).toBe(false);
    expect(evaluateWalkinEligibility({ ...base, endsAt: new Date(NOW.getTime() - 1000) }, attempt).ok).toBe(false);
  });
  test("plan targeting: allowed and blocked", () => {
    const targeted = { ...base, config: { planCodes: ["PRD-NIGHT-OWL"], nasCodes: [] } };
    expect(evaluateWalkinEligibility(targeted, attempt).ok).toBe(false);
    expect(evaluateWalkinEligibility(targeted, { ...attempt, planCode: "PRD-NIGHT-OWL" }).ok).toBe(true);
  });
  test("NAS targeting is STRICT — no NAS context never matches", () => {
    const targeted = { ...base, config: { planCodes: [], nasCodes: ["NAS-1"] } };
    expect(evaluateWalkinEligibility(targeted, { ...attempt, nasCode: null }).ok).toBe(false);
    expect(evaluateWalkinEligibility(targeted, { ...attempt, nasCode: "NAS-2" }).ok).toBe(false);
    expect(evaluateWalkinEligibility(targeted, { ...attempt, nasCode: "NAS-1" }).ok).toBe(true);
  });
});

describe("bestWalkinPromo", () => {
  test("picks the highest discount among eligible promos", () => {
    const ten = promo({ code: "P10", discountValue: 10 });
    const fifty = promo({ code: "P50", discountValue: 50 });
    const paused = promo({ code: "PX", discountValue: 99, status: "PAUSED" });
    const best = bestWalkinPromo([ten, paused, fifty], "PRD-DAY-PASS", 20000, NOW);
    expect(best?.code).toBe("P50");
  });
  test("skips promos targeting other plans", () => {
    const other = promo({ code: "OTHER", eligibilityJson: JSON.stringify({ planCodes: ["PRD-OTHER"] }), discountValue: 99 });
    const mild = promo({ code: "MILD", discountValue: 10 });
    const best = bestWalkinPromo([other, mild], "PRD-DAY-PASS", 20000, NOW);
    expect(best?.code).toBe("MILD");
  });
  test("returns null when nothing is eligible", () => {
    expect(bestWalkinPromo([], "PRD", 20000, NOW)).toBe(null);
    const expired = promo({ startsAt: new Date(NOW.getTime() - 2 * HOUR), endsAt: new Date(NOW.getTime() - HOUR) });
    expect(bestWalkinPromo([expired], "PRD", 20000, NOW)).toBe(null);
  });
});

describe("walkinPromoBoardRow", () => {
  test("projects buyer-safe fields including bonus GB", () => {
    const row = walkinPromoBoardRow(promo({
      description: "Weekend special",
      entitlementType: "DATA",
      entitlementJson: JSON.stringify({ dataMb: 512, validityDays: 7 }),
    }));
    expect(row.code).toBe("PROMO-TEST");
    expect(row.discountLabel).toBe("20% off");
    expect(row.bonusGb).toBe(0.5);
    expect(row.planCodes).toEqual([]);
  });
  test("garbage entitlement JSON never crashes the board", () => {
    const row = walkinPromoBoardRow(promo({ entitlementJson: "oops" }));
    expect(row.bonusGb).toBe(null);
  });
});
