import { describe, expect, test } from "bun:test";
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
