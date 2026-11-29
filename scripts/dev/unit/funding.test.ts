// Unit tests — §38 funding instructions. Pins the pure guards shared by the
// agent funding-account endpoint and the settings PATCH write path: the
// NUBAN canonicalisation (digits-only storage), per-key length bounds,
// unpublish semantics (empty = configured false), and the configured flag
// maths. The live authorisation matrix (agent read / agent write 403 /
// super-admin write / audit + cache invalidation) is verified end-to-end in
// scripts/dev/verify-agent-funding.ts.
import { test, expect, describe } from "bun:test";
import {
  FUNDING_CATEGORY,
  FUNDING_KEYS,
  FUNDING_DEMO,
  FUNDING_SETTING_SPECS,
  validateFundingSetting,
  fundingConfigured,
} from "../../../src/lib/funding";

describe("funding setting specs", () => {
  test("exactly four keys, all FUNDING-categorised defaults", () => {
    expect(FUNDING_SETTING_SPECS).toHaveLength(4);
    expect(new Set(FUNDING_SETTING_SPECS.map((s) => s.key)).size).toBe(4);
    expect(new Set(Object.values(FUNDING_KEYS))).toEqual(new Set(FUNDING_SETTING_SPECS.map((s) => s.key)));
    expect(FUNDING_CATEGORY).toBe("FUNDING");
  });

  test("demo defaults are coherent (payee present, 10-digit NUBAN)", () => {
    for (const spec of FUNDING_SETTING_SPECS) {
      expect(FUNDING_DEMO[spec.key].length).toBeLessThanOrEqual(spec.maxLength);
    }
    expect(/^\d{10}$/.test(FUNDING_DEMO[FUNDING_KEYS.accountNumber])).toBe(true);
  });
});

describe("validateFundingSetting — account number", () => {
  test("canonicalises spaces and dashes to bare digits", () => {
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "0123 456 789")).toEqual({ ok: true, value: "0123456789" });
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "0123-456-789")).toEqual({ ok: true, value: "0123456789" });
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "  0123456789  ")).toEqual({ ok: true, value: "0123456789" });
  });

  test("rejects letters, wrong lengths and symbol soup", () => {
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "abc").ok).toBe(false);
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "012345678").ok).toBe(false); // 9 digits
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "01234567890").ok).toBe(false); // 11 digits
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "01234567`89").ok).toBe(false);
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "NAIRA-ACC").ok).toBe(false);
  });

  test("empty string is allowed = unpublish", () => {
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "")).toEqual({ ok: true, value: "" });
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, "   ")).toEqual({ ok: true, value: "" });
    expect(validateFundingSetting(FUNDING_KEYS.accountNumber, null)).toEqual({ ok: true, value: "" });
  });
});

describe("validateFundingSetting — free-text fields", () => {
  test("trims and bounds bank/account names (80)", () => {
    expect(validateFundingSetting(FUNDING_KEYS.bankName, "  Wema Bank  ")).toEqual({ ok: true, value: "Wema Bank" });
    expect(validateFundingSetting(FUNDING_KEYS.accountName, "x".repeat(81)).ok).toBe(false);
    expect(validateFundingSetting(FUNDING_KEYS.accountName, "x".repeat(80)).ok).toBe(true);
  });

  test("bounds the agent-facing note (300)", () => {
    expect(validateFundingSetting(FUNDING_KEYS.note, "y".repeat(301)).ok).toBe(false);
    expect(validateFundingSetting(FUNDING_KEYS.note, "y".repeat(300)).ok).toBe(true);
  });

  test("unknown funding_ key is rejected (no accidental pass-through)", () => {
    expect(validateFundingSetting("funding_routing_number", "9").ok).toBe(false);
    expect(validateFundingSetting("funding_", "x").ok).toBe(false);
  });

  test("non-string input never throws", () => {
    expect(validateFundingSetting(FUNDING_KEYS.bankName, undefined)).toEqual({ ok: true, value: "" });
    expect(validateFundingSetting(FUNDING_KEYS.bankName, 42)).toEqual({ ok: true, value: "42" });
    // @ts-expect-error — adversarial object input must stringify safely
    expect(validateFundingSetting(FUNDING_KEYS.bankName, { a: 1 }).ok).toBe(true);
  });
});

describe("fundingConfigured", () => {
  test("true only when all three payee fields are non-empty", () => {
    expect(fundingConfigured("Wema Bank", "Heedfx Networks Ltd", "0123456789")).toBe(true);
    expect(fundingConfigured("", "Heedfx Networks Ltd", "0123456789")).toBe(false);
    expect(fundingConfigured("Wema Bank", "", "0123456789")).toBe(false);
    expect(fundingConfigured("Wema Bank", "Heedfx Networks Ltd", "")).toBe(false);
  });
});
