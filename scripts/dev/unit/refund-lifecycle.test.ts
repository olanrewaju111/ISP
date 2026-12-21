import { describe, expect, test } from "bun:test";
import { allocatePromoUsage } from "@/lib/promo-accounting";
import { baseUsedMb } from "@/lib/rollover";
import {
  remainingRefundableKobo,
  refundDispatchClaimable,
  paymentStatusAfterRefund,
  portalRefundAccessState,
} from "@/lib/payments/refund-lifecycle";

describe("persistent refund lifecycle invariants", () => {
  test("caps confirmed plus reserved refunds at the verified capture", () => {
    expect(remainingRefundableKobo(10_000, 2_000, 3_000)).toBe(5_000);
    expect(remainingRefundableKobo(10_000, 8_000, 3_000)).toBeNull();
    expect(remainingRefundableKobo(10_000, -1, 0)).toBeNull();
    expect(remainingRefundableKobo(Number.MAX_SAFE_INTEGER + 1, 0, 0)).toBeNull();
  });

  test("provider dispatch can be claimed only once from an undispatched pending row", () => {
    expect(refundDispatchClaimable("PENDING", null)).toBe(true);
    expect(refundDispatchClaimable("PENDING", new Date())).toBe(false);
    expect(refundDispatchClaimable("UNKNOWN", null)).toBe(false);
    expect(refundDispatchClaimable("SUBMITTED", null)).toBe(false);
  });

  test("partial refunds preserve successful payment while full capture becomes refunded", () => {
    expect(paymentStatusAfterRefund("SUCCESSFUL", 10_000, 2_000, 3_000)).toBe("SUCCESSFUL");
    expect(paymentStatusAfterRefund("SUCCESSFUL", 10_000, 7_000, 3_000)).toBe("REFUNDED");
    expect(paymentStatusAfterRefund("FAILED", 8_000, 0, 8_000)).toBe("REFUNDED");
    expect(paymentStatusAfterRefund("FAILED", 8_000, 0, 2_000)).toBe("FAILED");
  });

  test("portal never discloses voucher while refund is reserved or confirmed", () => {
    expect(portalRefundAccessState({
      paymentStatus: "SUCCESSFUL", captured: 10_000, refunded: 0, reserved: 1_000, refundStatuses: ["SUBMITTED"],
    })).toBe("REFUND_PENDING");
    expect(portalRefundAccessState({
      paymentStatus: "REFUNDED", captured: 10_000, refunded: 10_000, reserved: 0, refundStatuses: ["CONFIRMED"],
    })).toBe("REFUNDED");
    expect(portalRefundAccessState({
      paymentStatus: "SUCCESSFUL", captured: 10_000, refunded: 0, reserved: 0, refundStatuses: [],
    })).toBe("AVAILABLE");
    expect(portalRefundAccessState({
      paymentStatus: "PENDING", captured: 0, refunded: 0, reserved: 0, refundStatuses: [],
    })).toBe("UNAVAILABLE");
  });
});


describe("promotional entitlement accounting", () => {
  test("allocates actual traffic FIFO across grants without exceeding aggregate or grant balances", () => {
    const result = allocatePromoUsage(900, 700, [
      { id: "oldest", grantedMb: 400, usedMb: 350 },
      { id: "next", grantedMb: 500, usedMb: 0 },
    ]);
    expect(result.totalMb).toBe(550);
    expect(result.draws).toEqual([
      { id: "oldest", amountMb: 50 },
      { id: "next", amountMb: 500 },
    ]);
  });

  test("never consumes beyond the sum of active entitlement balances", () => {
    const result = allocatePromoUsage(1_000, 2_000, [
      { id: "grant-a", grantedMb: 100, usedMb: 100 },
      { id: "grant-b", grantedMb: 250, usedMb: 25 },
    ]);
    expect(result.totalMb).toBe(225);
    expect(result.draws).toEqual([{ id: "grant-b", amountMb: 225 }]);
  });

  test("rejects corrupt negative or over-consumed entitlement balances", () => {
    expect(() => allocatePromoUsage(-1, 10, [])).toThrow("INVALID_PROMO_USAGE_INPUT");
    expect(() => allocatePromoUsage(10, 10, [{ id: "bad", grantedMb: 10, usedMb: 11 }]))
      .toThrow("INVALID_PROMO_GRANT_BALANCE");
  });
});


describe("promotional versus paid allowance accounting", () => {
  test("paid usage excludes both consumed promo data and rollover", () => {
    expect(baseUsedMb({ dataUsedMb: 900, promoDataUsedMb: 300, rolloverUsedMb: 200 })).toBe(400);
    expect(baseUsedMb({ dataUsedMb: 100, promoDataUsedMb: 150, rolloverUsedMb: 20 })).toBe(0);
  });
});
