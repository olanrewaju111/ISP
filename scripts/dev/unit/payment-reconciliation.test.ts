import { describe, expect, test } from "bun:test";
import { paymentReconciliationDisposition } from "../../../src/lib/payment-reconciliation";

describe("provider payment reconciliation classification", () => {
  test("only explicit provider success states can settle", () => {
    expect(paymentReconciliationDisposition("FLUTTERWAVE", "successful")).toBe("SETTLE_SUCCESS");
    expect(paymentReconciliationDisposition("OPAY", "SUCCESS")).toBe("SETTLE_SUCCESS");
    expect(paymentReconciliationDisposition("FLUTTERWAVE", "success")).toBe("NO_CHANGE");
    expect(paymentReconciliationDisposition("OPAY", "SUCCESSFUL")).toBe("NO_CHANGE");
  });

  test("only explicit provider terminal failures can fail a payment", () => {
    for (const status of ["FAILED", "CANCELLED"]) {
      expect(paymentReconciliationDisposition("FLUTTERWAVE", status)).toBe("SETTLE_FAILURE");
    }
    for (const status of ["FAIL", "FAILED", "CLOSE", "CANCEL"]) {
      expect(paymentReconciliationDisposition("OPAY", status)).toBe("SETTLE_FAILURE");
    }
    expect(paymentReconciliationDisposition("FLUTTERWAVE", "ERROR")).toBe("NO_CHANGE");
    expect(paymentReconciliationDisposition("OPAY", "UNKNOWN")).toBe("NO_CHANGE");
  });

  test("pending provider states never settle or fail", () => {
    expect(paymentReconciliationDisposition("FLUTTERWAVE", "PENDING")).toBe("MARK_PENDING");
    expect(paymentReconciliationDisposition("OPAY", "INITIAL")).toBe("MARK_PENDING");
    expect(paymentReconciliationDisposition("OPAY", "PENDING")).toBe("MARK_PENDING");
    expect(paymentReconciliationDisposition("FLUTTERWAVE", "NOT_FOUND")).toBe("NO_CHANGE");
  });

  test("unknown providers fail closed", () => {
    expect(paymentReconciliationDisposition("MOCK", "SUCCESS")).toBe("NO_CHANGE");
  });
});
