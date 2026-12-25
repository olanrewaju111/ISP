export type PromoAuditStage = "reservation" | "confirmation";

/** Produce fixed, non-sensitive audit metadata for promo workflow failures. */
export function promoFailureAudit(
  stage: PromoAuditStage,
  error: unknown,
  isPromoError = false,
): { reason: string; errorClass: "PromoError" | "Error" | "UnknownError" } {
  return {
    reason: stage === "reservation"
      ? isPromoError ? "Promo validation failed" : "Promo reservation failed"
      : stage === "confirmation" ? "Promo confirmation failed" : "Promo workflow failed",
    errorClass: isPromoError ? "PromoError" : error instanceof Error ? "Error" : "UnknownError",
  };
}
