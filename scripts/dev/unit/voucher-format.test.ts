import { describe, expect, test } from "bun:test";
import { formatVoucherCodeInput } from "../../../src/lib/voucher-format";

describe("formatVoucherCodeInput", () => {
  test("inserts separators as a voucher is typed", () => {
    expect(formatVoucherCodeInput("HFXV")).toBe("HFXV-");
    expect(formatVoucherCodeInput("HFXV1")).toBe("HFXV-1");
    expect(formatVoucherCodeInput("HFXV1234")).toBe("HFXV-1234-");
    expect(formatVoucherCodeInput("HFXV12345678")).toBe("HFXV-1234-5678-");
    expect(formatVoucherCodeInput("HFXV123456789ABC")).toBe("HFXV-1234-5678-9ABC");
  });

  test("normalises pasted codes and ignores separators and invalid characters", () => {
    expect(formatVoucherCodeInput(" hfxv-abcd-1234-efgh ")).toBe("HFXV-ABCD-1234-EFGH");
    expect(formatVoucherCodeInput("HFXV abcd!1234 efgh")).toBe("HFXV-ABCD-1234-EFGH");
  });

  test("caps the input at the generated voucher length", () => {
    expect(formatVoucherCodeInput("HFXV123456789ABCDEFG")).toBe("HFXV-1234-5678-9ABC");
  });

  test("handles empty input", () => {
    expect(formatVoucherCodeInput("")).toBe("");
  });
});
