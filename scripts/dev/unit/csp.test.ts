import { describe, expect, test } from "bun:test";
import { buildContentSecurityPolicy } from "../../../src/lib/csp";

describe("request-scoped Content Security Policy", () => {
  test("allows only scripts carrying the per-request nonce", () => {
    const nonce = Buffer.from("unique-test-csp-nonce-2026").toString("base64");
    const policy = buildContentSecurityPolicy(nonce);
    const scriptSrc = policy.split("; ").find((part) => part.startsWith("script-src"));

    expect(scriptSrc).toContain(`'nonce-${nonce}'`);
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
  });

  test("retains required app policy without weakening script execution", () => {
    const policy = buildContentSecurityPolicy(Buffer.from("another-unique-csp-nonce").toString("base64"));
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
  });

  test("allows eval only in development, never inline script execution", () => {
    const nonce = Buffer.from("development-only-csp-nonce").toString("base64");
    const policy = buildContentSecurityPolicy(nonce, true);
    const scriptSrc = policy.split("; ").find((part) => part.startsWith("script-src"));
    expect(scriptSrc).toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  test("rejects malformed or insufficient nonces", () => {
    expect(() => buildContentSecurityPolicy("short")).toThrow("Invalid CSP nonce");
    expect(() => buildContentSecurityPolicy("invalid nonce with spaces and angle<>")).toThrow("Invalid CSP nonce");
  });
});
