/**
 * Only local preflight/configuration failures and explicit provider 4xx
 * rejections prove no checkout was created. Transport errors, 5xx responses,
 * malformed replies and unknown failures are ambiguous and must stay
 * reconcilable as INITIATED.
 */
export function isDefinitePaymentInitiationFailureCode(code: string): boolean {
  return ["PROVIDER_NOT_CONFIGURED", "RETURN_URL_NOT_CONFIGURED", "PROVIDER_REJECTED"].includes(code);
}
