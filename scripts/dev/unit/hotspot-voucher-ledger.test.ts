import { describe, expect, test } from "bun:test";
import { hasUnambiguousVoucherLedgerForNasRepair } from "../../../src/lib/hotspot-voucher-ledger";

const at = (value: string) => new Date(value);
const voucher = {
  createdAt: at("2026-12-19T09:00:00.000Z"),
  soldAt: at("2026-12-22T10:00:00.000Z"),
  redeemedAt: at("2026-12-24T11:00:00.000Z"),
};
const history = [
  { id: "sale-1", type: "SOLD_TO_CUSTOMER", createdAt: at("2026-12-22T10:00:10.000Z") },
  { id: "redeem-1", type: "REDEEMED", createdAt: at("2026-12-24T11:00:10.000Z") },
];

describe("hasUnambiguousVoucherLedgerForNasRepair", () => {
  test("accepts one sale and one later redemption within bounded DB/app clock skew", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, voucher)).toBe(true);
  });

  test("rejects missing persisted sale or redemption timestamps", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, { ...voucher, soldAt: null })).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, { ...voucher, redeemedAt: null })).toBe(false);
  });

  test("rejects missing, duplicated, or reversed lifecycle ledger events", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair(history.slice(1), voucher)).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair([...history, history[0]], voucher)).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair([...history, history[1]], voucher)).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair([
      { ...history[0], createdAt: at("2026-12-24T11:00:10.000Z") },
      { ...history[1], createdAt: at("2026-12-22T10:00:10.000Z") },
    ], voucher)).toBe(false);
  });

  test("rejects returned, revoked, or expired lifecycle history", () => {
    for (const type of ["RETURNED", "REVOKED", "EXPIRED"]) {
      expect(hasUnambiguousVoucherLedgerForNasRepair([
        ...history,
        { id: type, type, createdAt: at("2026-12-24T12:00:00.000Z") },
      ], voucher)).toBe(false);
    }
  });

  test("rejects timestamp disagreement beyond the 60-second tolerance", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair([
      { ...history[0], createdAt: at("2026-12-22T10:01:01.000Z") },
      history[1],
    ], voucher)).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair([
      history[0],
      { ...history[1], createdAt: at("2026-12-24T11:01:01.000Z") },
    ], voucher)).toBe(false);
  });

  test("rejects invalid dates instead of allowing NaN comparisons to pass", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, {
      ...voucher, createdAt: new Date("invalid"),
    })).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair([
      { ...history[0], createdAt: new Date("invalid") }, history[1],
    ], voucher)).toBe(false);
  });

  test("rejects negative or non-finite tolerance values", () => {
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, voucher, -1)).toBe(false);
    expect(hasUnambiguousVoucherLedgerForNasRepair(history, voucher, Number.NaN)).toBe(false);
  });
});
