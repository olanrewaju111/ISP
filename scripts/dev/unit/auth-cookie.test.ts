import { describe, expect, test } from "bun:test";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

describe("shouldUseSecureCookie", () => {
  test("honours an explicit Secure setting in production and non-production", () => {
    expect(shouldUseSecureCookie("production", "true")).toBe(true);
    expect(shouldUseSecureCookie("production", "false")).toBe(false);
    expect(shouldUseSecureCookie("development", "true")).toBe(true);
    expect(shouldUseSecureCookie("test", "false")).toBe(false);
  });

  test("defaults to Secure in production when the setting is absent or invalid", () => {
    expect(shouldUseSecureCookie("production", undefined)).toBe(true);
    expect(shouldUseSecureCookie("production", "invalid")).toBe(true);
  });

  test("defaults to non-Secure outside production when the setting is absent or invalid", () => {
    expect(shouldUseSecureCookie("development", undefined)).toBe(false);
    expect(shouldUseSecureCookie("test", "invalid")).toBe(false);
    expect(shouldUseSecureCookie(undefined, undefined)).toBe(false);
  });
});
