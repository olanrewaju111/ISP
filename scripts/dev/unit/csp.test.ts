import { describe, expect, test } from "bun:test";
import { buildContentSecurityPolicy, nasFormActionOrigins } from "../../../src/lib/csp";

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

  test("permits only private registered NAS form-action origins", () => {
    expect(nasFormActionOrigins("10.32.0.1")).toEqual(["http://10.32.0.1"]);
    expect(nasFormActionOrigins("10.32.0.1:8088")).toEqual(["http://10.32.0.1:8088"]);
    expect(nasFormActionOrigins("10.32.0.1:80")).toEqual(["http://10.32.0.1"]);
    expect(nasFormActionOrigins("nas-epe-01.int.myworldconnect.com:8088")).toEqual(["http://nas-epe-01.int.myworldconnect.com:8088"]);
    expect(nasFormActionOrigins("203.0.113.10")).toEqual([]);
    expect(nasFormActionOrigins("169.254.1.1")).toEqual([]);
    expect(nasFormActionOrigins("127.0.0.1:8080")).toEqual([]);
    expect(nasFormActionOrigins("127.0.0.1:8080", null, null, true)).toEqual(["http://127.0.0.1:8080"]);
  });

  test("accepts CoovaChilli UAM origin only when IP and port match the registered NAS", () => {
    expect(nasFormActionOrigins("10.32.0.1", "10.32.0.1", "3990")).toEqual([
      "http://10.32.0.1",
      "http://10.32.0.1:3990",
    ]);
    expect(nasFormActionOrigins("10.32.0.1", "10.32.0.2", "3990")).toEqual(["http://10.32.0.1"]);
    expect(nasFormActionOrigins("10.32.0.1", "10.32.0.1", "8080")).toEqual(["http://10.32.0.1"]);
  });

  test("CSP includes validated NAS origins but filters arbitrary external form targets", () => {
    const nonce = Buffer.from("nas-csp-policy-test-nonce").toString("base64");
    const policy = buildContentSecurityPolicy(nonce, false, [
      "http://10.32.0.1",
      "https://attacker.example",
      "http://203.0.113.10",
    ]);
    expect(policy).toContain("form-action 'self' http://10.32.0.1");
    expect(policy).not.toContain("attacker.example");
    expect(policy).not.toContain("203.0.113.10");
  });

  test("rejects malformed or insufficient nonces", () => {
    expect(() => buildContentSecurityPolicy("short")).toThrow("Invalid CSP nonce");
    expect(() => buildContentSecurityPolicy("invalid nonce with spaces and angle<>")).toThrow("Invalid CSP nonce");
  });
});
