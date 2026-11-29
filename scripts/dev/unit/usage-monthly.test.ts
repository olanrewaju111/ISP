// Unit tests — §27 follow-up per-month usage rollup (?months param). Pins the
// Lagos month-key semantics (the fixed UTC+1 shift moves the month boundary
// too), the Dec→Jan year boundary, the shared delta walk at month granularity
// (same implementation as the daily rollup — anti-drift by construction), and
// the ?months gate parsing. The DB orchestration is the shared
// fetchServiceAccountingEvents helper exercised by the daily rollup, plus the
// live endpoint check.
import { test, expect, describe } from "bun:test";
import {
  lagosMonthKey,
  lagosMonthKeys,
  monthlyUsageBuckets,
  parseMonthsParam,
  startOfLagosMonth,
} from "../../../src/lib/usage-monthly";

// Fixed "now": 2026-11-24T12:00:00Z = 13:00 Lagos — never drifts with the clock.
const NOW = new Date("2026-11-24T12:00:00Z");

type Spec = [sessionId: string, iso: string, inMb: number, outMb: number];
function rows(specs: Spec[]) {
  return specs.map(([sessionId, iso, inputOctetsMb, outputOctetsMb]) => ({
    sessionId, reportedAt: new Date(iso), inputOctetsMb, outputOctetsMb,
  }));
}
function month(months: { month: string; downMb: number; upMb: number }[], key: string) {
  const m = months.find((x) => x.month === key);
  expect(m).toBeDefined();
  return m!;
}

describe("lagosMonthKey / startOfLagosMonth / lagosMonthKeys — fixed UTC+1 month boundaries", () => {
  test("23:30Z on the last UTC day of a month is already the NEXT Lagos month", () => {
    expect(lagosMonthKey(new Date("2025-11-30T23:30:00Z"))).toBe("2025-12");
    expect(lagosMonthKey(new Date("2025-12-31T22:59:59Z"))).toBe("2025-12");
    expect(lagosMonthKey(new Date("2026-01-01T00:30:00Z"))).toBe("2026-01");
  });

  test("start of the Lagos month is 23:00Z of the last UTC day of the previous month", () => {
    expect(startOfLagosMonth(new Date("2026-11-10T05:00:00Z")).toISOString()).toBe("2026-10-31T23:00:00.000Z");
    expect(startOfLagosMonth(new Date("2026-01-01T00:30:00Z")).toISOString()).toBe("2025-12-31T23:00:00.000Z");
  });

  test("lagosMonthKeys walks backwards across the Dec→Jan year boundary", () => {
    expect(lagosMonthKeys(new Date("2026-01-15T10:00:00Z"), 3)).toEqual(["2025-11", "2025-12", "2026-01"]);
    expect(lagosMonthKeys(NOW, 2)).toEqual(["2026-10", "2026-11"]);
    expect(lagosMonthKeys(NOW, 24)[0]).toBe("2024-12");
    expect(lagosMonthKeys(NOW, 24)).toHaveLength(24);
  });
});

describe("monthlyUsageBuckets — delta semantics at month granularity", () => {
  test("session crossing a month boundary splits at the Lagos month edge", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-10-31T20:00:00Z", 100, 0],  // Lagos Oct 31 21:00 → Oct
      ["A", "2026-10-31T23:30:00Z", 250, 0],  // Lagos Nov 1 00:30 — delta 150 → Nov
      ["A", "2026-11-05T10:00:00Z", 300, 0],  // delta 50 → Nov
    ]), { months: 2, now: NOW });
    expect(month(months, "2026-10").downMb).toBe(100);
    expect(month(months, "2026-11").downMb).toBe(200);
  });

  test("carry-over baseline: pre-window events never dump the cumulative", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-01-10T10:00:00Z", 1000, 0],  // far outside the 2-month window
      ["A", "2026-11-10T10:00:00Z", 1200, 0],  // delta vs baseline = 200, NOT 1200
    ]), { months: 2, now: NOW });
    expect(months.reduce((acc, m) => acc + m.downMb, 0)).toBe(200);
    expect(month(months, "2026-11").downMb).toBe(200);
  });

  test("counter reset clamps at zero", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-11-03T08:00:00Z", 500, 0],
      ["A", "2026-11-03T08:05:00Z", 300, 0],   // reset — clamped
      ["A", "2026-11-03T08:10:00Z", 400, 0],   // resumes from 300 → delta 100
    ]), { months: 1, now: NOW });
    expect(month(months, "2026-11").downMb).toBe(600);
  });

  test("future-dated rows are dropped — a fast NAS clock fabricates nothing", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-12-20T10:00:00Z", 9000, 0],  // beyond the 5-minute skew
    ]), { months: 3, now: NOW });
    expect(months.reduce((acc, m) => acc + m.downMb, 0)).toBe(0);
    expect(months.every((m) => Number.isFinite(m.downMb) && Number.isFinite(m.upMb))).toBe(true);
  });

  test("up and down accumulate independently", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-11-01T09:00:00Z", 100, 5],
      ["A", "2026-11-02T09:00:00Z", 300, 15],
    ]), { months: 1, now: NOW });
    expect(month(months, "2026-11").downMb).toBe(300);
    expect(month(months, "2026-11").upMb).toBe(15);
  });

  test("months array is exactly N entries, oldest→newest, zero-filled", () => {
    const { months } = monthlyUsageBuckets([], { months: 3, now: NOW });
    expect(months.map((m) => m.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(months.every((m) => m.downMb === 0 && m.upMb === 0)).toBe(true);
  });

  test("degenerate month count clamps: 0 → 1, 999 → 24", () => {
    expect(monthlyUsageBuckets([], { months: 0, now: NOW }).months).toHaveLength(1);
    expect(monthlyUsageBuckets([], { months: 999, now: NOW }).months).toHaveLength(24);
  });

  test("fractional counters are rounded to 1 decimal", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-11-20T09:00:00Z", 16.1625, 0],
    ]), { months: 1, now: NOW });
    expect(month(months, "2026-11").downMb).toBe(16.2);
  });

  test("anti-drift: monthly totals equal the sum of clamped deltas, same walk as daily", () => {
    const { months } = monthlyUsageBuckets(rows([
      ["A", "2026-11-01T09:00:00Z", 100, 10],
      ["A", "2026-11-24T09:00:00Z", 500, 20],
      ["B", "2026-11-24T10:00:00Z", 250, 0],
    ]), { months: 1, now: NOW });
    expect(months[0].downMb + months[0].upMb).toBe(500 + 20 + 250);
  });
});

describe("parseMonthsParam — gate semantics", () => {
  test("absent param closes the gate (no monthly query, response unchanged)", () => {
    expect(parseMonthsParam(null)).toEqual({ ok: true, months: 0 });
  });
  test("valid integers at both bounds", () => {
    expect(parseMonthsParam("1")).toEqual({ ok: true, months: 1 });
    expect(parseMonthsParam("6")).toEqual({ ok: true, months: 6 });
    expect(parseMonthsParam("24")).toEqual({ ok: true, months: 24 });
  });
  test("out-of-range and garbage are rejected, never silently clamped", () => {
    for (const v of ["0", "25", "999", "", "abc", "6.5", "-1", "+6", "1e2", " 6", "6 ", " 6", "٢٤", "６"]) {
      expect(parseMonthsParam(v).ok).toBe(false);
    }
  });
  test("leading zeros are a plain integer, not a trick", () => {
    expect(parseMonthsParam("06")).toEqual({ ok: true, months: 6 });
  });
});
