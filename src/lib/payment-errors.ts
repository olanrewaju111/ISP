export interface SafePaymentInitiationFailure {
  code: string;
  errorClass: string;
  failureReason: string;
  publicMessage: string;
}

/**
 * Provider error messages are untrusted: they can echo response bodies, URLs,
 * customer data or request details. Persist and return only a bounded,
 * application-owned classification.
 */
export function safePaymentInitiationFailure(error: unknown): SafePaymentInitiationFailure {
  const candidate = error && typeof error === "object"
    ? error as { code?: unknown; name?: unknown }
    : {};
  // Only accept application-owned adapter codes. A syntactically valid provider
  // string can still be an echoed credential or other attacker-controlled data.
  const allowedCodes = new Set([
    "PROVIDER_NOT_CONFIGURED",
    "RETURN_URL_NOT_CONFIGURED",
    "PROVIDER_REJECTED",
    "PROVIDER_MALFORMED",
  ]);
  const rawCode = typeof candidate.code === "string" ? candidate.code : "";
  const code = allowedCodes.has(rawCode) ? rawCode : "PROVIDER_ERROR";
  const allowedErrorClasses = new Set([
    "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
    "URIError", "EvalError", "AbortError", "TimeoutError",
  ]);
  const rawName = typeof candidate.name === "string" ? candidate.name : "";
  const errorClass = allowedErrorClasses.has(rawName) ? rawName : "UnknownError";
  return {
    code,
    errorClass,
    failureReason: `Payment provider initiation failed (${code})`,
    publicMessage: "The payment provider could not start checkout. Please retry or contact support with the payment reference.",
  };
}


/**
 * Only a provider's explicit rejection or a local preflight/configuration
 * failure proves that no checkout was created. Transport failures, malformed
 * responses and unknown errors are ambiguous: leave the payment INITIATED so
 * the server-to-server reconciliation worker can inspect the merchant ref.
 */
export function isDefinitePaymentInitiationFailure(code: string): boolean {
  return ["PROVIDER_NOT_CONFIGURED", "RETURN_URL_NOT_CONFIGURED", "PROVIDER_REJECTED"].includes(code);
}

/** Provider refund messages are untrusted; persist only an application-owned status summary. */
export function safeRefundOutcomeReason(status: "SUBMITTED" | "REJECTED" | "UNKNOWN"): string {
  switch (status) {
    case "SUBMITTED":
      return "Provider accepted the refund request; settlement is not yet confirmed";
    case "REJECTED":
      return "Provider rejected the refund request";
    case "UNKNOWN":
      return "Provider refund outcome is unknown; reconciliation is required";
  }
}