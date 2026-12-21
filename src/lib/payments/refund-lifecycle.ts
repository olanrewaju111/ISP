/** Pure guards shared by refund APIs and portal purchase disclosure. */
export const ACTIVE_REFUND_STATUSES = ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW"] as const;

export function remainingRefundableKobo(captured: number, refunded: number, reserved: number): number | null {
  if (![captured, refunded, reserved].every(Number.isSafeInteger)) return null;
  if (captured <= 0 || refunded < 0 || reserved < 0) return null;
  const remaining = captured - refunded - reserved;
  return remaining >= 0 ? remaining : null;
}

export function refundDispatchClaimable(status: string, submittedAt: Date | null): boolean {
  return status === "PENDING" && submittedAt === null;
}

export function paymentStatusAfterRefund(
  currentStatus: string,
  captured: number,
  refundedBefore: number,
  refundAmount: number,
): string {
  return refundedBefore + refundAmount >= captured
    ? "REFUNDED"
    : currentStatus === "FAILED" ? "FAILED" : "SUCCESSFUL";
}

export function portalRefundAccessState(input: {
  paymentStatus: string;
  captured: number;
  refunded: number;
  reserved: number;
  refundStatuses: string[];
}): "AVAILABLE" | "REFUND_PENDING" | "REFUNDED" | "UNAVAILABLE" {
  if (
    input.paymentStatus === "REFUNDED" ||
    (input.captured > 0 && input.refunded >= input.captured) ||
    input.refundStatuses.includes("CONFIRMED")
  ) return "REFUNDED";
  if (
    input.reserved > 0 ||
    input.refundStatuses.some((status) => (ACTIVE_REFUND_STATUSES as readonly string[]).includes(status))
  ) return "REFUND_PENDING";
  return input.paymentStatus === "SUCCESSFUL" ? "AVAILABLE" : "UNAVAILABLE";
}
