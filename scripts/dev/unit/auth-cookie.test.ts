import { describe, expect, test } from "bun:test";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

describe("shouldUseSecureCookie", () => {
  test("always enables Secure in production, including when explicitly misconfigured false", () => {
    expect(shouldUseSecureCookie("production", "false")).toBe(true);
    expect(shouldUseSecureCookie("production", undefined)).toBe(true);
  });
  test("honours an explicit Secure setting outside production", () => {
    expect(shouldUseSecureCookie("development", "true")).toBe(true);
    expect(shouldUseSecureCookie("test", "false")).toBe(false);
    expect(shouldUseSecureCookie(undefined, undefined)).toBe(false);
  });
});
