import { describe, expect, test } from "bun:test";
import { isDefinitePaymentInitiationFailure, safePaymentInitiationFailure } from "../../../src/lib/payment-errors";

describe("provider initiation failure classification", () => {
  test("only local preflight failures and explicit provider rejection are definite", () => {
    for (const code of ["PROVIDER_NOT_CONFIGURED", "RETURN_URL_NOT_CONFIGURED", "PROVIDER_REJECTED"]) {
      expect(isDefinitePaymentInitiationFailure(code)).toBe(true);
    }
  });

  test("timeouts, malformed responses and unknown errors remain ambiguous", () => {
    for (const code of ["PROVIDER_ERROR", "PROVIDER_MALFORMED", "AbortError", "TimeoutError", "UNKNOWN"]) {
      expect(isDefinitePaymentInitiationFailure(code)).toBe(false);
    }
    expect(isDefinitePaymentInitiationFailure(safePaymentInitiationFailure(new Error("socket timeout")).code)).toBe(false);
  });

  test("provider-controlled messages never become persisted failure reasons", () => {
    const failure = safePaymentInitiationFailure(Object.assign(new Error("secret-bearing response body"), { code: "UNTRUSTED_PROVIDER_TEXT" }));
    expect(failure.code).toBe("PROVIDER_ERROR");
    expect(failure.failureReason).not.toContain("secret-bearing");
    expect(failure.publicMessage).not.toContain("secret-bearing");
  });
});
