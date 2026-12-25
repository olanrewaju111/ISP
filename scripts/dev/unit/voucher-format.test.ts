import { describe, expect, test } from "bun:test";
import { formatVoucherCodeInput, formatVoucherCodeInputWithCaret } from "../../../src/lib/voucher-format";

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

describe("formatVoucherCodeInputWithCaret", () => {
  test("keeps the caret before an auto-inserted trailing separator", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV", 4)).toEqual({ value: "HFXV-", caret: 4 });
  });

  test("preserves the logical caret when editing in the middle", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV-ABXCD-1234", 8)).toEqual({ value: "HFXV-ABXC-D123-4", caret: 8 });
  });

  test("preserves a caret immediately after an existing separator", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV-ABCD", 5)).toEqual({ value: "HFXV-ABCD-", caret: 5 });
  });

  test("crosses generated separators when the caret is in a later group", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV1", 5)).toEqual({ value: "HFXV-1", caret: 6 });
  });

  test("keeps a caret before a separator when backspace removes that separator", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV", 4)).toEqual({ value: "HFXV-", caret: 4 });
  });

  test("keeps a caret within the truncated maximum length", () => {
    expect(formatVoucherCodeInputWithCaret("HFXV123456789ABCDEFG", 20)).toEqual({ value: "HFXV-1234-5678-9ABC", caret: 19 });
  });
});
