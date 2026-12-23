// Sweep round 3 — unit tests for the pure guards introduced by the
// end-to-end adversarial review (hotspot/admin/portal surfaces).
import { describe, expect, test } from "bun:test";
import { refundLedgerReference, nextRefundSeq } from "../../../src/lib/payments/refund-math";
import { buyerSafeFailureReason } from "../../../src/lib/hotspot-purchase";
import { chilliHandbackTrusted, safeDst } from "../../../src/lib/hotspot";
import { safeBrowsingTarget } from "../../../src/lib/portal-url";
import { stripSecretsDeep } from "../../../src/lib/redact";
import { takeCap, dateParam, money2dp, moneySigned2dp } from "../../../src/lib/api";
import { hashSessionToken, isSessionDigest } from "../../../src/lib/session-token";

// ---------------------------------------------------------------- refund ledger

describe("refund ledger reference sequencing", () => {
  test("first refund keeps the historical bare form (backward compat with existing REF- rows)", () => {
    expect(refundLedgerReference("PAY-000123", 1)).toBe("REF-PAY-000123");
  });
  test("later partials append the sequence", () => {
    expect(refundLedgerReference("PAY-000123", 2)).toBe("REF-PAY-000123-2");
    expect(refundLedgerReference("PAY-000123", 12)).toBe("REF-PAY-000123-12");
  });
  test("nextRefundSeq: no prior rows -> 1", () => {
    expect(nextRefundSeq("PAY-000123", [])).toBe(1);
  });
  test("nextRefundSeq: bare row counts as 1", () => {
    expect(nextRefundSeq("PAY-000123", ["REF-PAY-000123"])).toBe(2);
  });
  test("nextRefundSeq: highest suffixed row wins", () => {
    expect(nextRefundSeq("PAY-000123", ["REF-PAY-000123", "REF-PAY-000123-2", "REF-PAY-000123-3"])).toBe(4);
  });
  test("nextRefundSeq: a different payment's rows are ignored", () => {
    expect(nextRefundSeq("PAY-000123", ["REF-PAY-0001234", "REF-PAY-000999"])).toBe(1);
  });
  test("nextRefundSeq: unknown suffix shape counts as occupied (fail closed)", () => {
    expect(nextRefundSeq("PAY-000123", ["REF-PAY-000123-weird"])).toBe(2);
  });
  test("non-positive sequence is rejected", () => {
    expect(() => refundLedgerReference("PAY-000123", 0)).toThrow();
    expect(() => refundLedgerReference("PAY-000123", 1.5)).toThrow();
  });
});

// ------------------------------------------------------------- buyer-safe copy

describe("buyerSafeFailureReason", () => {
  test("amount mismatch translates to payer copy", () => {
    expect(buyerSafeFailureReason("Amount mismatch: provider 50000 vs initiated 25000")).toBe(
      "The payment amount did not match the plan price. Your payment is under review; contact the hotspot agent with your reference.",
    );
  });
  test("provider status prefixes never leak the raw provider string", () => {
    expect(buyerSafeFailureReason("Provider status \"abandoned\"")).toBe("The payment was cancelled or declined at the payment provider.");
  });
  test("refund bookkeeping copy never leaks internal notes or promises repayment", () => {
    expect(buyerSafeFailureReason("Partially refunded ₦300.00 of ₦500.00 — good will (Ada")).toBe(
      "A refund has been recorded for this purchase. Voucher access is unavailable; contact the hotspot agent with your payment reference.",
    );
  });
  test("stock exhaustion gives the buyer an actionable contact path", () => {
    expect(buyerSafeFailureReason("Central stock exhausted for HFX-2GB — operator must refund PAY-000123 or restock")).toContain("owes you a refund");
  });
  test("raw adapter errors degrade to generic copy (no internals to the buyer)", () => {
    const out = buyerSafeFailureReason("ECONNREFUSED 10.0.0.42:443 upstream secret-key=abc");
    expect(out).not.toContain("10.0.0.42");
    expect(out).not.toContain("secret-key");
    expect(out).toContain("did not complete");
  });
  test("empty/null degrades safely", () => {
    expect(buyerSafeFailureReason(null)).toBe("The payment did not complete");
    expect(buyerSafeFailureReason("")).toBe("The payment did not complete");
  });
});

// ------------------------------------------------------------- chilli trust

describe("chilli hand-back trust gate", () => {
  test("unregistered RFC1918 addresses are rejected (LAN membership is not NAS identity)", () => {
    expect(chilliHandbackTrusted("10.10.0.1", [], "3990")).toBe(false);
    expect(chilliHandbackTrusted("192.168.24.1", [], "3990")).toBe(false);
    expect(chilliHandbackTrusted("172.16.5.5", [], "3990")).toBe(false);
    expect(chilliHandbackTrusted("100.64.0.1", ["100.64.0.1"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("169.254.1.1", ["169.254.1.1"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("192.0.2.1", ["192.0.2.1"], "3990")).toBe(false);
  });
  test("public IPv4 is rejected even if accidentally listed as a NAS", () => {
    expect(chilliHandbackTrusted("6.6.6.6", ["6.6.6.6"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("8.8.8.8", [], "3990")).toBe(false);
  });
  test("a custom UAM port is accepted only when explicitly registered with that NAS IP", () => {
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1:8080"], "8080")).toBe(true);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "8080")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.2", ["10.10.0.1:8080"], "8080")).toBe(false);
  });
  test("registered loopback, link-local and CGNAT addresses are never accepted", () => {
    for (const ip of ["127.0.0.1", "169.254.1.1", "100.64.0.1"]) {
      expect(chilliHandbackTrusted(ip, [ip], "3990")).toBe(false);
    }
  });
  test("IPv4-mapped and native IPv6 literals are rejected", () => {
    expect(chilliHandbackTrusted("::ffff:6.6.6.6", ["6.6.6.6"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("::ffff:10.0.0.9", ["10.0.0.9"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("2001:db8::1", ["2001:db8::1"], "3990")).toBe(false);
  });
  test("only an exact registered private IPv4 NAS on the UAM listener is trusted", () => {
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "3990")).toBe(true);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1:8080"], "8080")).toBe(true);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1:8080"], "3990")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.2", ["10.10.0.1"], "3990")).toBe(false);
    expect(chilliHandbackTrusted(" 10.10.0.1 ", ["10.10.0.1"], "3990")).toBe(true);
  });
  test("unregistered, malformed and out-of-range UAM ports are rejected", () => {
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "80")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "8080")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "0")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "65536")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"], "abc")).toBe(false);
    expect(chilliHandbackTrusted("10.10.0.1", ["10.10.0.1"])).toBe(false);
  });
  test("empty/garbage fails closed", () => {
    expect(chilliHandbackTrusted("")).toBe(false);
    expect(chilliHandbackTrusted(null)).toBe(false);
    expect(chilliHandbackTrusted("not-an-ip", ["not-an-ip"], "3990")).toBe(false);
  });
});

// ------------------------------------------------------------- portal URL guards

describe("portal URL guards", () => {
  test("safeDst (server) blocks javascript:/data: and keeps http(s)", () => {
    expect(safeDst("javascript:alert(1)")).toBeNull();
    expect(safeDst("data:text/html,<script>")).toBeNull();
    expect(safeDst("http://example.com/x")).toBe("http://example.com/x");
    expect(safeDst(null)).toBeNull();
  });
  test("safeBrowsingTarget (client mirror) has the same contract", () => {
    expect(safeBrowsingTarget("javascript:alert(1)")).toBeNull();
    expect(safeBrowsingTarget("JAVASCRIPT:x")).toBeNull();
    expect(safeBrowsingTarget("data:1")).toBeNull();
    expect(safeBrowsingTarget("https://portal.example/landing")).toBe("https://portal.example/landing");
    expect(safeBrowsingTarget("")).toBeNull();
  });
});

// ------------------------------------------------------------- redaction

describe("stripSecretsDeep", () => {
  test("nulls credential fields at any depth, case-insensitively", () => {
    const input = {
      name: "svc",
      radiusSecret: "S3cret!",
      nasDevice: { code: "NAS-1", ApiUsername: "admin", apiSecret: "hunter2", CoaSecret: "shh" },
      subscriptions: [{ service: { passwordHash: "hfx2:a:b", code: "HFX-S-1" } }],
    };
    const out = stripSecretsDeep(input) as typeof input & { nasDevice: Record<string, unknown> };
    expect(out.radiusSecret).toBeNull();
    expect(out.name).toBe("svc");
    expect(out.nasDevice["ApiUsername"]).toBeNull();
    expect(out.nasDevice["apiSecret"]).toBeNull();
    expect(out.nasDevice["CoaSecret"]).toBeNull();
    expect(out.nasDevice["code"]).toBe("NAS-1");
    expect(out.subscriptions[0].service.passwordHash).toBeNull();
    expect(out.subscriptions[0].service.code).toBe("HFX-S-1");
  });
  test("arrays and scalars pass through untouched", () => {
    expect(stripSecretsDeep([1, 2, 3])).toEqual([1, 2, 3]);
    expect(stripSecretsDeep("plain")).toBe("plain");
    expect(stripSecretsDeep(null)).toBeNull();
  });
  test("does not mutate the input", () => {
    const input = { radiusSecret: "x", nested: { apiSecret: "y" } };
    stripSecretsDeep(input);
    expect(input.radiusSecret).toBe("x");
    expect(input.nested.apiSecret).toBe("y");
  });
});

// ------------------------------------------------------------- api guards

describe("api input guards", () => {
  test("takeCap floors at 1 and clamps to max (negative take used to 500 Prisma)", () => {
    expect(takeCap(null, 100, 200)).toBe(100);
    expect(takeCap("-50", 100, 200)).toBe(1);
    expect(takeCap("999999", 100, 200)).toBe(200);
    expect(takeCap("abc", 100, 200)).toBe(100);
  });
  test("dateParam rejects garbage, accepts ISO", () => {
    expect(dateParam(null)).toBeNull();
    expect(dateParam("")).toBeNull();
    expect(dateParam("garbage")).toBeNull();
    expect(dateParam("2026-01-15T10:00:00Z")?.getUTCFullYear()).toBe(2026);
  });
  test("money2dp accepts 2-decimal money and rejects fractional kobo", () => {
    expect(money2dp(100)).toBe(10000);
    expect(money2dp("100.50")).toBe(10050);
    expect(money2dp(100.999)).toBeNull();
    expect(money2dp(0)).toBeNull();
    expect(money2dp(-5)).toBeNull();
    expect(money2dp("abc")).toBeNull();
    expect(money2dp(" 100.50 ")).toBe(10050);
    expect(money2dp("1e3")).toBeNull();
    expect(money2dp(true)).toBeNull();
    expect(money2dp("21474836.47")).toBe(2147483647);
    expect(money2dp("21474836.48")).toBeNull();
    expect(money2dp("9007199254740991")).toBeNull();
  });

  test("moneySigned2dp accepts signed 2-decimal adjustments within Prisma Int", () => {
    expect(moneySigned2dp(100)).toBe(10000);
    expect(moneySigned2dp("100.50")).toBe(10050);
    expect(moneySigned2dp("-100.50")).toBe(-10050);
    expect(moneySigned2dp("-0.01")).toBe(-1);
    expect(moneySigned2dp("0")).toBeNull();
    expect(moneySigned2dp("-0.00")).toBeNull();
    expect(moneySigned2dp("100.999")).toBeNull();
    expect(moneySigned2dp("21474836.47")).toBe(2147483647);
    expect(moneySigned2dp("-21474836.47")).toBe(-2147483647);
    expect(moneySigned2dp("21474836.48")).toBeNull();
    expect(moneySigned2dp("-21474836.48")).toBeNull();
    expect(moneySigned2dp("--1")).toBeNull();
    expect(moneySigned2dp("-")).toBeNull();
    expect(moneySigned2dp("1e3")).toBeNull();
    expect(moneySigned2dp(true)).toBeNull();
    expect(moneySigned2dp(Number.NaN)).toBeNull();
  });
});

// ------------------------------------------------------------- session digests

describe("session token digest at rest", () => {
  test("digest is deterministic, prefixed, and not the plaintext", () => {
    const t = "abc123def456";
    expect(hashSessionToken(t)).toBe(hashSessionToken(t));
    expect(hashSessionToken(t)).toMatch(/^s1:[0-9a-f]{64}$/);
    expect(hashSessionToken(t)).not.toBe(t);
  });
  test("legacy plaintext rows are recognisable (not digests)", () => {
    expect(isSessionDigest(hashSessionToken("t"))).toBe(true);
    expect(isSessionDigest("a".repeat(64))).toBe(false);
  });
  test("different tokens produce different digests", () => {
    expect(hashSessionToken("t1")).not.toBe(hashSessionToken("t2"));
  });
});
