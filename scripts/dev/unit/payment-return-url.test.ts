import { describe, expect, test } from "bun:test";
import { resolvePlatformReturnUrl } from "@/lib/payment-return-url";

describe("platform payment return URL", () => {
  const origin = "https://isp.example.com";

  test("resolves relative paths onto the configured HTTPS origin", () => {
    expect(resolvePlatformReturnUrl("/wallet", origin)).toBe("https://isp.example.com/wallet");
  });

  test("rejects external, protocol-relative, and credential-bearing URLs", () => {
    expect(resolvePlatformReturnUrl("https://evil.example/steal", origin)).toBeNull();
    expect(resolvePlatformReturnUrl("//evil.example/steal", origin)).toBeNull();
    expect(resolvePlatformReturnUrl("https://user:pass@isp.example.com/path", origin)).toBeNull();
  });

  test("only permits HTTP on local development origins", () => {
    expect(resolvePlatformReturnUrl("/", "http://localhost:3000")).toBe("http://localhost:3000/");
    expect(resolvePlatformReturnUrl("/", "http://isp.example.com")).toBeNull();
    expect(resolvePlatformReturnUrl("/", "not a URL")).toBeNull();
  });
});
