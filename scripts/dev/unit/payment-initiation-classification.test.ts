import { describe, expect, test } from "bun:test";
import { isDefinitePaymentInitiationFailureCode } from "../../../src/lib/payment-initiation-classification";

describe("payment initiation failure certainty", () => {
  test("only explicit local or provider rejection codes are terminal", () => {
    for (const code of ["PROVIDER_NOT_CONFIGURED", "RETURN_URL_NOT_CONFIGURED", "PROVIDER_REJECTED"]) {
      expect(isDefinitePaymentInitiationFailureCode(code)).toBe(true);
    }
  });

  test("transport errors, 5xx, malformed and unknown responses remain ambiguous", () => {
    for (const code of ["PROVIDER_ERROR", "PROVIDER_MALFORMED", "AbortError", "TimeoutError", "UNKNOWN"]) {
      expect(isDefinitePaymentInitiationFailureCode(code)).toBe(false);
    }
  });
});
