// Unit tests — voucher code masking (global security surface, BR-013/FR-VCH-009):
// every system surface shows codes with the last six digits hidden; the only
// reveal is the post-sale receipt. Locks the exact prefix/tail behaviour all
// masked exports rely on.
import { describe, expect, test } from "bun:test";
import { maskVoucherCode, naira } from "@/lib/format";

describe("maskVoucherCode", () => {
  test("hides exactly the last 6 digits, preserving the prefix", () => {
    expect(maskVoucherCode("HFXV-1C7B-8BF4-9616")).toBe("HFXV-1C7B-8BF••••••");
  });
  test("full format HFXV-XXXX-XXXX-XXXX keeps group separators", () => {
    const masked = maskVoucherCode("HFXV-ABCD-EFGH-123456");
    expect(masked.startsWith("HFXV-ABCD-EFGH-")).toBe(true);
    expect(masked.endsWith("••••••")).toBe(true);
  });
  test("empty / null / undefined → empty string (no accidental reveal)", () => {
    expect(maskVoucherCode(null)).toBe("");
    expect(maskVoucherCode(undefined)).toBe("");
    expect(maskVoucherCode("")).toBe("");
  });
  test("short codes are fully masked (length ≤ 6)", () => {
    expect(maskVoucherCode("ABC123")).toBe("••••••");
    expect(maskVoucherCode("AB")).toBe("••");
  });
  test("7-char code keeps 1 leading character", () => {
    expect(maskVoucherCode("ABCDEFG")).toBe("A••••••");
  });
});

describe("naira formatting", () => {
  test("kobo → naira display", () => {
    expect(naira(150000)).toBe("₦1,500");
  });
  test("naira passthrough when fromKobo=false", () => {
    expect(naira(1500, false)).toBe("₦1,500");
  });
});
