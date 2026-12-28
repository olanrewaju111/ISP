import { describe, expect, test } from "bun:test";
import { staffFundingIdempotencyKey } from "../../../src/lib/staff-funding-idempotency";

describe("staff funding idempotency", () => {
  test("valid keys are hashed and scoped to the authenticated staff user", () => {
    const first = staffFundingIdempotencyKey("staff-1", "request_1234567890123456");
    expect(first).toBe(staffFundingIdempotencyKey("staff-1", "request_1234567890123456"));
    expect(first).not.toBe(staffFundingIdempotencyKey("staff-2", "request_1234567890123456"));
    expect(first).not.toContain("request_1234567890123456");
  });

  test("rejects missing, short, long, padded and unsafe keys", () => {
    for (const raw of [undefined, null, "", "short", " key-123456789012", "key-123456789012 ", "bad/key-123456789", "x".repeat(129)]) {
      expect(staffFundingIdempotencyKey("staff-1", raw)).toBeNull();
    }
  });
});
