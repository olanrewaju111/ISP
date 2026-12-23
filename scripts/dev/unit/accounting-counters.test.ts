import { describe, expect, test } from "bun:test";
import { MAX_ACCOUNTING_COUNTER_MB, processAccountingEvent } from "@/lib/network";
import { accountingCounterTransition } from "@/lib/network";

describe("RADIUS cumulative counter epochs", () => {
  test("charges only the increase for a normal cumulative counter", () => {
    expect(accountingCounterTransition(100, 125)).toEqual({
      valueMb: 125, deltaMb: 25, reset: false,
    });
  });

  test("treats a lower counter on a newer accounting snapshot as a new epoch", () => {
    expect(accountingCounterTransition(100, 7)).toEqual({
      valueMb: 7, deltaMb: 7, reset: true,
    });
  });

  test("preserves the baseline when an octet attribute is absent", () => {
    expect(accountingCounterTransition(100, undefined)).toEqual({
      valueMb: 100, deltaMb: 0, reset: false,
    });
  });

  test("does not count a repeated counter twice", () => {
    expect(accountingCounterTransition(100, 100)).toEqual({
      valueMb: 100, deltaMb: 0, reset: false,
    });
  });

  test("clamps negative malformed values to zero and flags the reset", () => {
    expect(accountingCounterTransition(100, -5)).toEqual({
      valueMb: 0, deltaMb: 0, reset: true,
    });
  });
});


describe("processAccountingEvent direct counter validation", () => {
  test("rejects non-finite, negative and implausibly large direct counter values before DB access", async () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, MAX_ACCOUNTING_COUNTER_MB + 1]) {
      const result = await processAccountingEvent({
        sessionKey: "invalid-counter-test",
        eventType: "INTERIM",
        inputOctetsMb: value,
      });
      expect(result).toEqual({ processed: false, anomaly: "COUNTER_IMPLAUSIBLE" });
    }
  });
  test("rejects an implausible combined upload plus download session counter", async () => {
    const result = await processAccountingEvent({
      sessionKey: "combined-counter-test",
      eventType: "INTERIM",
      inputOctetsMb: MAX_ACCOUNTING_COUNTER_MB * 0.6,
      outputOctetsMb: MAX_ACCOUNTING_COUNTER_MB * 0.6,
    });
    expect(result).toEqual({ processed: false, anomaly: "COUNTER_IMPLAUSIBLE" });
  });
  test("rejects invalid direct event timestamps before DB access", async () => {
    const result = await processAccountingEvent({
      sessionKey: "invalid-reported-at-test",
      eventType: "INTERIM",
      reportedAt: new Date(Number.NaN),
    });
    expect(result).toEqual({ processed: false, anomaly: "REPORTED_AT_INVALID" });
  });
});
