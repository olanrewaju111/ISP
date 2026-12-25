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
  const rawCode = typeof candidate.code === "string" ? candidate.code : "";
  const code = /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : "PROVIDER_ERROR";
  const rawName = typeof candidate.name === "string" ? candidate.name : "";
  const errorClass = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(rawName) ? rawName : "UnknownError";
  return {
    code,
    errorClass,
    failureReason: `Payment provider initiation failed (${code})`,
    publicMessage: "The payment provider could not start checkout. Please retry or contact support with the payment reference.",
  };
}
