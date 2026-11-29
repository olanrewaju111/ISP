// Unit tests — §43 sequence-allocation primitive. Pins maxNumericSuffix
// against both starvation failure modes that the take-12 string-desc windows
// shipped with:
//   1. non-numeric sibling codes (HFX-S-VERIFY-…, HFX-C-HOTSPOT) sort above
//      every numeric code and parseInt to NaN — the old windows collapsed to
//      seq 0 and walked into low collisions (live REF_EXHAUSTED outage);
//   2. a digit-width crossing (…9999 → …10000) hides the true max below the
//      zero-padded narrower codes in lexicographic order.
import { test, expect, describe } from "bun:test";
import { maxNumericSuffix } from "../../../src/lib/sequence";

describe("maxNumericSuffix", () => {
  test("finds the max numeric suffix among same-width codes", () => {
    expect(maxNumericSuffix([{ code: "HFX-S-0001" }, { code: "HFX-S-0007" }, { code: "HFX-S-0003" }], "HFX-S-")).toBe(7);
  });

  test("ignores non-numeric sibling codes that starve a string-desc window (live outage shape)", () => {
    // Exactly the lab-DB shape: 57 HFX-S-VERIFY-… rows, all of which sort ABOVE
    // every numeric code — the old take-12 window saw only these.
    const rows = [
      { code: "HFX-S-VERIFY-mwmqe0zz" },
      { code: "HFX-S-VERIFY-mwmodmte" },
      { code: "HFX-S-VERIFY-mwmo6qcl" },
      { code: "HFX-S-0104" },
      { code: "HFX-S-0110" },
    ];
    expect(maxNumericSuffix(rows, "HFX-S-")).toBe(110);
  });

  test("survives a digit-width crossing (…9999 → …10000)", () => {
    const rows = [{ code: "HFX-S-9999" }, { code: "HFX-S-10000" }, { code: "HFX-S-10001" }];
    expect(maxNumericSuffix(rows, "HFX-S-")).toBe(10001);
  });

  test("named/legacy codes never poison the sequence (HFX-C-HOTSPOT shape)", () => {
    const rows = [{ code: "HFX-C-HOTSPOT" }, { code: "HFX-C-PS01" }, { code: "HFX-C-0179" }];
    expect(maxNumericSuffix(rows, "HFX-C-")).toBe(179);
    expect(maxNumericSuffix([{ code: "HFX-C-HOTSPOT" }], "HFX-C-")).toBe(0);
  });

  test("lenient parseInt traps are rejected — suffix must be ALL digits", () => {
    // parseInt("9X") is 9 — the strict regex must not let it count.
    expect(maxNumericSuffix([{ code: "PAY-9ABC" }], "PAY-")).toBe(0);
    expect(maxNumericSuffix([{ code: "PAY-0001" }, { code: "PAY-0002abc" }], "PAY-")).toBe(1);
  });

  test("empty set and absent prefix yield 0", () => {
    expect(maxNumericSuffix([], "PAY-")).toBe(0);
    expect(maxNumericSuffix([{ code: "INV-000004" }], "PAY-")).toBe(0);
  });

  test("wider unpadded suffixes compare numerically, not lexicographically", () => {
    expect(maxNumericSuffix([{ code: "HFX-SUB-999999" }, { code: "HFX-SUB-1000000" }], "HFX-SUB-")).toBe(1000000);
  });
});
