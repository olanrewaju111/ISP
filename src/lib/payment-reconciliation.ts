export type PaymentReconciliationDisposition = "SETTLE_SUCCESS" | "SETTLE_FAILURE" | "MARK_PENDING" | "NO_CHANGE";

/** Only provider terminal states explicitly understood by our adapters are actionable. */
export function paymentReconciliationDisposition(provider: string, status: string): PaymentReconciliationDisposition {
  const normalized = status.trim().toUpperCase();
  if (provider === "FLUTTERWAVE") {
    if (normalized === "SUCCESSFUL") return "SETTLE_SUCCESS";
    if (normalized === "FAILED" || normalized === "CANCELLED") return "SETTLE_FAILURE";
    if (normalized === "PENDING") return "MARK_PENDING";
    return "NO_CHANGE";
  }
  if (provider === "OPAY") {
    if (normalized === "SUCCESS") return "SETTLE_SUCCESS";
    if (["FAIL", "FAILED", "CLOSE", "CANCEL"].includes(normalized)) return "SETTLE_FAILURE";
    if (["PENDING", "INITIAL"].includes(normalized)) return "MARK_PENDING";
    return "NO_CHANGE";
  }
  return "NO_CHANGE";
}
