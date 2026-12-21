import { describe, expect, test } from "bun:test";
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

// CI validation branch marker: no runtime behavior.
