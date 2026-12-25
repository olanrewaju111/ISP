import { describe, expect, test } from "bun:test";
import { promoFailureAudit } from "../../../src/lib/promo-audit";

describe("promo failure audit summaries", () => {
  test("does not persist PromoError messages or attacker-controlled details", () => {
    const error = new Error("Authorization: Bearer secret customer@example.com");
    expect(promoFailureAudit("reservation", error, true)).toEqual({
      reason: "Promo validation failed",
      errorClass: "PromoError",
    });
  });

  test("uses a fixed confirmation reason", () => {
    expect(promoFailureAudit("confirmation", new Error("database URL and credentials"))).toEqual({
      reason: "Promo confirmation failed",
      errorClass: "Error",
    });
  });

  test("handles non-Error rejection values safely", () => {
    expect(promoFailureAudit("reservation", { message: "secret token" })).toEqual({
      reason: "Promo reservation failed",
      errorClass: "UnknownError",
    });
  });
});
