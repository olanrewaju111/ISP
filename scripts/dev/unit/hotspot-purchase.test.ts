// Unit tests — captive portal ONLINE PURCHASE pure surface (hotspot-purchase.ts).
// The DB-touching orchestration (initiation, settlement hook, activation claim,
// poll self-heal) is verified live in scripts/dev/verify-portal-purchase.sh;
// here we pin the pure contracts the public surface depends on: purpose
// encoding, token discipline (the ONLY thing standing between a guessable
// payment reference and a full voucher code), and the provider return URL.
import { describe, expect, test } from "bun:test";
import {
  PORTAL_PURCHASE_PREFIX,
  PORTAL_TOKEN_PREFIX,
  portalPurchasePurpose,
  productFromPurpose,
  activationNote,
  isPurchaseToken,
  verifyPurchaseToken,
  withReturnParams,
  newPurchaseToken,
  initiatePortalPurchase,
} from "../../../src/lib/hotspot-purchase";

describe("portal purchase purpose payload", () => {
  test("encodes product code onto the payment purpose column", () => {
    expect(portalPurchasePurpose("PRD-DAY-PASS")).toBe("VOUCHER_PURCHASE:PRD-DAY-PASS");
    expect(portalPurchasePurpose("PRDX")).toBe("VOUCHER_PURCHASE:PRDX");
    expect(portalPurchasePurpose("A-1")).toBe("VOUCHER_PURCHASE:A-1");
  });

  test("rejects hostile / malformed product codes before they reach the DB", () => {
    for (const bad of ["", "a:b", "../etc", "PRD DAY", "PRD;DROP", "prd-day", "-LEAD", `${"X".repeat(61)}`]) {
      let threw = false;
      try {
        portalPurchasePurpose(bad);
      } catch (err) {
        threw = true;
        expect((err as { code?: string }).code).toBe("INVALID_PRODUCT");
      }
      expect(threw).toBe(true);
    }
  });

  test("round-trips purpose -> product code", () => {
    const code = productFromPurpose(portalPurchasePurpose("PRD-WEEK-SURF"));
    expect(code).toBe("PRD-WEEK-SURF");
  });

  test("non-portal purposes yield null (settlement hook ignores wallet funding)", () => {
    expect(productFromPurpose("WALLET_FUNDING")).toBeNull();
    expect(productFromPurpose("SUBSCRIPTION")).toBeNull();
    expect(productFromPurpose("")).toBeNull();
    // malformed suffix — the prefix gate catches it, regex re-validates
    expect(productFromPurpose(`${PORTAL_PURCHASE_PREFIX}:bad code`)).toBeNull();
    expect(productFromPurpose(`${PORTAL_PURCHASE_PREFIX}:`)).toBeNull();
  });
});

describe("purchase token discipline (code-disclosure gate)", () => {
  test("minted tokens are 32 lowercase hex chars", () => {
    for (let i = 0; i < 20; i++) {
      const t = newPurchaseToken();
      expect(isPurchaseToken(t)).toBe(true);
      expect(t).toMatch(/^[0-9a-f]{32}$/);
    }
    // uniqueness sanity (128-bit space — collisions are absurd)
    const set = new Set(Array.from({ length: 200 }, () => newPurchaseToken()));
    expect(set.size).toBe(200);
  });

  test("isPurchaseToken rejects wrong shapes", () => {
    for (const bad of ["", null, undefined, "short", "A".repeat(32), `${"a".repeat(31)}g`, `${"a".repeat(64)}`]) {
      expect(isPurchaseToken(bad as string)).toBe(false);
    }
  });

  test("verifyPurchaseToken accepts only the exact minted pair", () => {
    const token = newPurchaseToken();
    expect(verifyPurchaseToken(`${PORTAL_TOKEN_PREFIX}${token}`, token)).toBe(true);
    expect(verifyPurchaseToken(`portal-${token}`, token)).toBe(true); // explicit prefix form
  });

  test("verifyPurchaseToken rejects wrong token, wrong prefix, absent key", () => {
    const token = newPurchaseToken();
    const other = newPurchaseToken();
    expect(verifyPurchaseToken(`${PORTAL_TOKEN_PREFIX}${token}`, other)).toBe(false);
    expect(verifyPurchaseToken(token, token)).toBe(false); // missing "portal-" prefix
    expect(verifyPurchaseToken(null, token)).toBe(false);
    expect(verifyPurchaseToken(undefined, token)).toBe(false);
    expect(verifyPurchaseToken(`web-user-1-1700000000`, token)).toBe(false); // console-initiated payments
    expect(verifyPurchaseToken(`${PORTAL_TOKEN_PREFIX}${token}`, `${token}0`)).toBe(false); // length mismatch
  });
});

describe("activation marker + provider return URL", () => {
  test("activation note embeds the reference between # guards (prefix-collision safe)", () => {
    const note = activationNote("PAY-000123");
    expect(note).toBe("Portal purchase #PAY-000123#");
    // PAY-0001234 must NOT match a PAY-000123 lookup
    expect(note.includes(activationNote("PAY-0001234"))).toBe(false);
  });

  test("withReturnParams appends pay/ptok preserving any existing query", () => {
    expect(withReturnParams("https://portal.heedfx.ng/hotspot", "PAY-000123", "a".repeat(32))).toBe(
      `https://portal.heedfx.ng/hotspot?pay=PAY-000123&ptok=${"a".repeat(32)}`,
    );
    expect(withReturnParams("https://portal.heedfx.ng/hotspot?nas=NAS-1", "PAY-000007", "b".repeat(32))).toBe(
      `https://portal.heedfx.ng/hotspot?nas=NAS-1&pay=PAY-000007&ptok=${"b".repeat(32)}`,
    );
  });

  test("withReturnParams encodes the values it appends", () => {
    const url = withReturnParams("https://p.example/hotspot", "PAY-000123", "c".repeat(32));
    const sp = new URL(url);
    expect(sp.searchParams.get("pay")).toBe("PAY-000123");
    expect(sp.searchParams.get("ptok")).toBe("c".repeat(32));
  });
});

describe("walk-in purchase device identity gate", () => {
  test("rejects missing or invalid MAC before provisioning or payment creation", async () => {
    for (const mac of [null, undefined, "", "not-a-mac", "01:00:5E:00:00:01"]) {
      await expect(initiatePortalPurchase({ planCode: "PRD-DAY-PASS", mac })).rejects.toMatchObject({
        code: "MISSING_DEVICE_MAC",
        status: 422,
      });
    }
  });
});
