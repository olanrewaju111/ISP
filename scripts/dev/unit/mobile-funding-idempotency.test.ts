import { describe, expect, test } from "bun:test";
import {
  matchesMobileFundingIntent,
  mobileFundingIdempotencyKey,
} from "../../../src/lib/mobile-funding-idempotency";

describe("mobile wallet funding idempotency", () => {
  test("derives a stable account-scoped digest without storing the raw key", () => {
    const a = mobileFundingIdempotencyKey("account-1", "req_1234567890123456");
    const replay = mobileFundingIdempotencyKey("account-1", "req_1234567890123456");
    const otherAccount = mobileFundingIdempotencyKey("account-2", "req_1234567890123456");
    expect(a).toBe(replay);
    expect(a).not.toBe(otherAccount);
    expect(a).not.toContain("req_1234567890123456");
  });

  test("rejects missing, short, oversized, whitespace and unsafe keys", () => {
    for (const key of [undefined, null, "", "short", " key-with-space-123", "key-with-space-123 ", "bad/key/123456789", "x".repeat(129)]) {
      expect(() => mobileFundingIdempotencyKey("account-1", key)).toThrow();
    }
  });

  test("replays only the exact same immutable funding intent", () => {
    const payment = {
      customerAccountId: "account-1",
      walletId: "wallet-1",
      amount: 250000,
      provider: "OPAY",
      purpose: "WALLET_FUNDING",
      currency: "NGN",
    };
    const expected = { accountId: "account-1", walletId: "wallet-1", amount: 250000, provider: "OPAY" };
    expect(matchesMobileFundingIntent(payment, expected)).toBe(true);
    expect(matchesMobileFundingIntent(payment, { ...expected, amount: 250001 })).toBe(false);
    expect(matchesMobileFundingIntent(payment, { ...expected, provider: "FLUTTERWAVE" })).toBe(false);
    expect(matchesMobileFundingIntent(payment, { ...expected, accountId: "account-2" })).toBe(false);
    expect(matchesMobileFundingIntent(payment, { ...expected, walletId: "wallet-2" })).toBe(false);
    expect(matchesMobileFundingIntent({ ...payment, purpose: "SUBSCRIPTION" }, expected)).toBe(false);
    expect(matchesMobileFundingIntent({ ...payment, currency: "USD" }, expected)).toBe(false);
  });
});
