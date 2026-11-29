// Unit tests — §27 follow-up per-day usage rollup. The pure bucketing pins the
// delta semantics of processAccountingEvent (src/lib/network.ts): cumulative
// counters, delta = max(0, now − prev), baseline 0 at session start, counter
// resets clamped, Lagos day keys. The DB orchestration (window selection, caps,
// truncation flags) is exercised live via the detail endpoint check.
import { test, expect, describe } from "bun:test";
import { dailyUsageBuckets, lagosDayKey, startOfLagosDay } from "../../../src/lib/usage-daily";

// Fixed "now": 2026-11-24T12:00:00Z = 13:00 Lagos — never drifts with the clock.
const NOW = new Date("2026-11-24T12:00:00Z");

type Spec = [sessionId: string, iso: string, inMb: number, outMb: number];
function rows(specs: Spec[]) {
  return specs.map(([sessionId, iso, inputOctetsMb, outputOctetsMb]) => ({
    sessionId, reportedAt: new Date(iso), inputOctetsMb, outputOctetsMb,
  }));
}
function day(days: { day: string; downMb: number; upMb: number }[], key: string) {
  const d = days.find((x) => x.day === key);
  expect(d).toBeDefined();
  return d!;
}

describe("lagosDayKey / startOfLagosDay — fixed UTC+1, no DST", () => {
  test("23:30Z is already tomorrow in Lagos", () => {
    expect(lagosDayKey(new Date("2026-11-22T23:30:00Z"))).toBe("2026-11-23");
  });
  test("start of the Lagos day is 23:00Z of the previous UTC day", () => {
    expect(startOfLagosDay(new Date("2026-11-23T00:30:00Z")).toISOString()).toBe("2026-11-22T23:00:00.000Z");
  });
});

describe("dailyUsageBuckets — delta semantics", () => {
  test("START→INTERIM→STOP deltas accumulate on one day", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-24T09:00:00Z", 100, 10],
      ["A", "2026-11-24T09:05:00Z", 400, 20],
      ["A", "2026-11-24T09:10:00Z", 500, 25],
    ]), { days: 1, now: NOW });
    expect(days).toHaveLength(1);
    expect(day(days, "2026-11-24").downMb).toBe(500);
    expect(day(days, "2026-11-24").upMb).toBe(25);
  });

  test("multi-day session splits at the Lagos boundary (23:30Z → next day)", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-22T20:00:00Z", 100, 0],   // Lagos Nov 22 21:00
      ["A", "2026-11-22T23:30:00Z", 250, 0],   // Lagos Nov 23 00:30 — delta 150 lands on Nov 23
      ["A", "2026-11-23T10:00:00Z", 300, 0],   // delta 50 lands on Nov 23
    ]), { days: 14, now: NOW });
    expect(day(days, "2026-11-22").downMb).toBe(100);
    expect(day(days, "2026-11-23").downMb).toBe(200);
    expect(day(days, "2026-11-24").downMb).toBe(0);
  });

  test("carry-over session: pre-window history sets the baseline, never dumps the cumulative", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-01T10:00:00Z", 1000, 0],  // long before the 14-day window
      ["A", "2026-11-23T10:00:00Z", 1200, 0],  // delta vs baseline = 200, NOT 1200
    ]), { days: 14, now: NOW });
    const total = days.reduce((acc, d) => acc + d.downMb, 0);
    expect(total).toBe(200);
    expect(day(days, "2026-11-23").downMb).toBe(200);
  });

  test("counter reset clamps at zero and resumes from the reset value", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-24T08:00:00Z", 500, 0],
      ["A", "2026-11-24T08:05:00Z", 300, 0],   // reset — clamped, not negative
      ["A", "2026-11-24T08:10:00Z", 400, 0],   // resumes from 300 → delta 100
    ]), { days: 1, now: NOW });
    expect(day(days, "2026-11-24").downMb).toBe(600);
  });

  test("future-dated rows are dropped — a fast NAS clock fabricates nothing", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-25T23:00:00Z", 9000, 0],  // now+35h — beyond the 5-minute skew
    ]), { days: 3, now: NOW });
    expect(days.reduce((acc, d) => acc + d.downMb, 0)).toBe(0);
    expect(days.every((d) => Number.isFinite(d.downMb) && Number.isFinite(d.upMb))).toBe(true);
  });

  test("zero-usage and zero-length sessions yield zeros, never NaN", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-24T09:00:00Z", 0, 0],
      ["B", "2026-11-24T09:00:00Z", 0, 0],
    ]), { days: 1, now: NOW });
    expect(day(days, "2026-11-24").downMb).toBe(0);
    expect(day(days, "2026-11-24").upMb).toBe(0);
  });

  test("days array is exactly N entries, oldest→newest, zero-filled", () => {
    const { days } = dailyUsageBuckets([], { days: 3, now: NOW });
    expect(days.map((d) => d.day)).toEqual(["2026-11-22", "2026-11-23", "2026-11-24"]);
  });

  test("degenerate day count clamps to 1", () => {
    const { days } = dailyUsageBuckets([], { days: 0, now: NOW });
    expect(days).toHaveLength(1);
  });

  test("fractional counters are rounded to 1 decimal", () => {
    const { days } = dailyUsageBuckets(rows([
      ["A", "2026-11-24T09:00:00Z", 16.1625, 0],
    ]), { days: 1, now: NOW });
    expect(day(days, "2026-11-24").downMb).toBe(16.2);
  });
});
