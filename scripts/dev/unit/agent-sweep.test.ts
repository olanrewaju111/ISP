// Unit tests — §31 agent-area adversarial sweep. Pins the pure guards shared
// by the payouts route and the agent sales report: the YYYY-MM period key, the
// payout money guard (₦50M single-entry cap, integer-kobo, 2-decimal), the
// P2002-safe reference serial maths, the report range/groupBy validation
// (bogus dates used to 500 inside Prisma), and the risk-first bounded stock
// window. The DB orchestration (exact purchase aggregates, forced self-scope)
// is verified live in scripts/dev/verify-agent-sweep.ts.
import { test, expect, describe } from "bun:test";
import {
  parsePeriodKey,
  payoutKoboFromNaira,
  payoutRefSeq,
  payoutRefFromSeq,
  parseAgentReportRange,
  lagosPeriodKeyOf,
  orderStockRiskFirst,
  STOCK_ROW_CAP,
  PAYOUT_MAX_KOBO,
  commissionAccrualKobo,
} from "../../../src/lib/agent-params";

describe("parsePeriodKey", () => {
  test("absent → null (periodKey stays optional)", () => {
    expect(parsePeriodKey(undefined)).toEqual({ ok: true, value: null });
    expect(parsePeriodKey(null)).toEqual({ ok: true, value: null });
    expect(parsePeriodKey("")).toEqual({ ok: true, value: null });
  });
  test("valid YYYY-MM passes through", () => {
    expect(parsePeriodKey("2026-11")).toEqual({ ok: true, value: "2026-11" });
    expect(parsePeriodKey(" 2026-01 ")).toEqual({ ok: true, value: "2026-01" });
  });
  test("month out of range rejected", () => {
    expect(parsePeriodKey("2026-13").ok).toBe(false);
    expect(parsePeriodKey("2026-00").ok).toBe(false);
  });
  test("free text / wrong shapes rejected", () => {
    for (const bad of ["dec backlog", "202611", "2026-1", "26-11", "2026-11-01", "2026-11; DROP TABLE", "2026年11月"]) {
      expect(parsePeriodKey(bad).ok).toBe(false);
    }
  });
});

describe("payoutKoboFromNaira", () => {
  test("plain naira → integer kobo", () => {
    expect(payoutKoboFromNaira(500)).toEqual({ ok: true, value: 50_000 });
    expect(payoutKoboFromNaira("1250.5")).toEqual({ ok: true, value: 125_050 });
  });
  test("non-positive and non-numeric rejected", () => {
    for (const bad of [0, -5, "abc", "", null, NaN]) {
      expect(payoutKoboFromNaira(bad).ok).toBe(false);
    }
  });
  test("3-decimal drift rejected (money2dp parity)", () => {
    expect(payoutKoboFromNaira(100.999).ok).toBe(false);
    expect(payoutKoboFromNaira(0.001).ok).toBe(false);
  });
  test("Infinity / 1e999 rejected before the cap", () => {
    expect(payoutKoboFromNaira(1e999).ok).toBe(false);
    expect(payoutKoboFromNaira("1e999").ok).toBe(false);
  });
  test("cap boundary: ₦50,000,000 exact passes, one kobo more fails", () => {
    expect(payoutKoboFromNaira(50_000_000)).toEqual({ ok: true, value: PAYOUT_MAX_KOBO });
    const over = payoutKoboFromNaira(50_000_000.01);
    expect(over.ok).toBe(false);
  });
});

describe("payout reference serial", () => {
  test("zero-padded reference parses", () => {
    expect(payoutRefSeq("PAY-AG-000042")).toBe(42);
    expect(payoutRefSeq("PAY-AG-000000")).toBe(0);
  });
  test("malformed reference degrades to 0, never NaN", () => {
    expect(payoutRefSeq("PAY-AG-NaN")).toBe(0);
    expect(payoutRefSeq("garbage")).toBe(0);
    expect(payoutRefSeq("PAY-AG-1e2")).toBe(0);
  });
  test("seq → reference round-trip", () => {
    expect(payoutRefFromSeq(42)).toBe("PAY-AG-000042");
    expect(payoutRefFromSeq(0)).toBe("PAY-AG-000000");
    expect(payoutRefFromSeq(-3)).toBe("PAY-AG-000000");
    expect(payoutRefSeq(payoutRefFromSeq(123_456))).toBe(123_456);
  });
});

describe("commissionAccrualKobo", () => {
  test("margin × rate, rounded to the kobo (league-report parity)", () => {
    expect(commissionAccrualKobo(759_600, 0.12)).toBe(91_152); // AG-001 §34 demo figures
    expect(commissionAccrualKobo(6_330_000, 0.12)).toBe(759_600); // margin ₦63,300 → accrual ₦7,596
    expect(commissionAccrualKobo(12_345, 0.1)).toBe(1_235); // 1234.5 kobo rounds up
    expect(commissionAccrualKobo(1, 0.12)).toBe(0); // sub-kobo accrual rounds away
    expect(commissionAccrualKobo(0, 0.1)).toBe(0);
  });
  test("negative margin accrues negative (ceiling then rejects any payout)", () => {
    expect(commissionAccrualKobo(-50_000, 0.1)).toBe(-5_000);
  });
});

describe("parseAgentReportRange", () => {
  const now = new Date("2026-11-24T10:00:00.000Z");
  test("absent params → default 30-day window ending now, groupBy day", () => {
    const r = parseAgentReportRange(null, null, null, now);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.groupBy).toBe("day");
      expect(r.value.to.toISOString()).toBe(now.toISOString());
      expect(now.getTime() - r.value.from.getTime()).toBe(30 * 864e5);
    }
  });
  test("bogus dates rejected with a reason (was a Prisma 500)", () => {
    expect(parseAgentReportRange("banana", null, null, now).ok).toBe(false);
    expect(parseAgentReportRange(null, "not-a-date", null, now).ok).toBe(false);
    expect(parseAgentReportRange("2026-99-99", null, null, now).ok).toBe(false);
  });
  test("inverted range rejected", () => {
    const r = parseAgentReportRange("2026-11-24", "2026-11-01", null, now);
    expect(r.ok).toBe(false);
  });
  test("window beyond 366 days rejected, exactly 366 passes", () => {
    const over = parseAgentReportRange("2025-10-01", "2026-11-24", null, now);
    expect(over.ok).toBe(false);
    const exact = parseAgentReportRange("2025-11-24", "2026-11-24", null, now);
    expect(exact.ok).toBe(true);
  });
  test("groupBy whitelist", () => {
    expect(parseAgentReportRange(null, null, "week", now).ok).toBe(true);
    expect(parseAgentReportRange(null, null, "month", now).ok).toBe(true);
    expect(parseAgentReportRange(null, null, "banana", now).ok).toBe(false);
    expect(parseAgentReportRange(null, null, "", now).ok).toBe(true); // absent → day
  });
  test("ISO datetimes are accepted", () => {
    const r = parseAgentReportRange("2026-11-01T00:00:00Z", "2026-11-24T10:00:00Z", "day", now);
    expect(r.ok).toBe(true);
  });
});

describe("parseAgentReportRange — date-only bounds anchor to the Lagos day", () => {
  const now = new Date("2026-11-24T10:00:00.000Z");
  test("date-only to includes the WHOLE end Lagos day (was midnight UTC → end day dropped)", () => {
    const r = parseAgentReportRange("2026-11-20", "2026-11-22", "day", now);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // Lagos midnight of the 20th = 2026-11-19T23:00Z (fixed UTC+1)
      expect(r.value.from.toISOString()).toBe("2026-11-19T23:00:00.000Z");
      // inclusive end: 2026-11-22 23:59:59.999 Lagos = 2026-11-22T22:59:59.999Z
      expect(r.value.to.toISOString()).toBe("2026-11-22T22:59:59.999Z");
    }
  });
  test("a sale at 10:00 Lagos on the end date lands inside the window", () => {
    const r = parseAgentReportRange("2026-11-01", "2026-11-10", "day", now);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const saleAt = new Date("2026-11-10T09:00:00Z"); // 10:00 Lagos on the 10th
      expect(saleAt.getTime()).toBeGreaterThanOrEqual(r.value.from.getTime());
      expect(saleAt.getTime()).toBeLessThanOrEqual(r.value.to.getTime());
    }
  });
  test("day-only anchoring keeps the 366-day cap semantics", () => {
    expect(parseAgentReportRange("2025-11-24", "2026-11-24", "day", now).ok).toBe(true);
    expect(parseAgentReportRange("2025-10-01", "2026-11-24", "day", now).ok).toBe(false);
  });
  test("date-only garbage still rejected after the anchor path", () => {
    expect(parseAgentReportRange("2026-99-99", null, null, now).ok).toBe(false);
    expect(parseAgentReportRange(null, "2026-02-31", null, now).ok).toBe(false);
  });
});

describe("lagosPeriodKeyOf (report buckets follow the Lagos business day)", () => {
  test("day key rolls at Lagos midnight, not UTC", () => {
    // 22:59Z = 23:59 Lagos, still Nov 26
    expect(lagosPeriodKeyOf(new Date("2026-11-26T22:59:00Z"), "day")).toBe("2026-11-26");
    // 23:00Z = 00:00 Lagos → next Lagos day
    expect(lagosPeriodKeyOf(new Date("2026-11-26T23:00:00Z"), "day")).toBe("2026-11-27");
  });
  test("month key rolls Dec → Jan on the Lagos calendar (UTC would still say Dec)", () => {
    expect(lagosPeriodKeyOf(new Date("2025-12-31T23:30:00Z"), "month")).toBe("2026-01");
    expect(new Date("2025-12-31T23:30:00Z").getUTCMonth()).toBe(11); // the UTC month is Dec
  });
  test("week key is the Monday of the Lagos day's week", () => {
    // 2026-11-27 is a Friday; its Monday is 2026-11-23
    expect(lagosPeriodKeyOf(new Date("2026-11-27T12:00:00Z"), "week")).toBe("W-2026-11-23");
    expect(lagosPeriodKeyOf(new Date("2026-11-23T12:00:00Z"), "week")).toBe("W-2026-11-23");
  });
});

describe("orderStockRiskFirst (bounded risk-first stock window)", () => {
  const rows = [
    { batch: "VB-1", expiresAt: "2026-12-01", createdAt: "2026-10-01" },
    { batch: "VB-2", expiresAt: "2026-11-25", createdAt: "2026-10-05" },
    { batch: "VB-3", expiresAt: null, createdAt: "2026-09-01" }, // no expiry → last
    { batch: "VB-4", expiresAt: "2026-11-25", createdAt: "2026-09-30" }, // equal expiry, older first
  ];
  test("soonest expiry first, no-expiry last, equal expiry → oldest stock first", () => {
    const out = orderStockRiskFirst(rows);
    expect(out.map((r) => r.batch)).toEqual(["VB-4", "VB-2", "VB-1", "VB-3"]);
  });
  test("input array is not mutated", () => {
    orderStockRiskFirst(rows);
    expect(rows[0].batch).toBe("VB-1");
  });
  test("cap constant bounds the display window", () => {
    expect(STOCK_ROW_CAP).toBe(200);
  });
});
