import { describe, expect, test } from "bun:test";
import { isValidCoaPort } from "../../../src/lib/nas-validation";

describe("isValidCoaPort", () => {
  test("accepts valid decimal UDP ports", () => {
    for (const port of ["1", "1812", "3799", "65535"]) {
      expect(isValidCoaPort(port)).toBe(true);
    }
  });

  test("rejects empty, non-decimal and malformed values", () => {
    for (const port of ["", " ", "abc", "37a9", "37.99", "-1", "+3799", "3e3", "3799\n"]) {
      expect(isValidCoaPort(port)).toBe(false);
    }
  });

  test("rejects ports outside the UDP range", () => {
    for (const port of ["0", "65536", "99999"]) {
      expect(isValidCoaPort(port)).toBe(false);
    }
  });
});
