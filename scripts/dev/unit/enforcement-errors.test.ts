import { describe, expect, test } from "bun:test";
import { safeEnforcementErrorClass } from "../../../src/lib/enforcement-errors";

describe("safe NAS enforcement error classification", () => {
  test("allows ordinary built-in error classes only", () => {
    expect(safeEnforcementErrorClass(new TypeError("secret URL and token"))).toBe("TypeError");
    expect(safeEnforcementErrorClass(new Error("secret"))).toBe("Error");
  });

  test("does not trust attacker-controlled error names", () => {
    const hostile = new Error("Authorization: Bearer secret");
    hostile.name = "AuthorizationBearerTokenSecret";
    expect(safeEnforcementErrorClass(hostile)).toBe("UnknownError");
  });

  test("handles non-Error rejection values", () => {
    expect(safeEnforcementErrorClass({ name: "TypeError", message: "secret" })).toBe("UnknownError");
  });
});
