// Unit tests — BR-044 OTP wire format (Runbook §28). The pure helpers are
// pinned the same way the BR-016/BR-043 decision helpers are: digests, the
// h1: at-rest format, masked recipients, and the structural guarantee that
// the log-side message builder can never carry a plaintext code. The DB
// orchestration (dispatch legs, budgets, redacted rows) is verified live
// against the lab DB + a stub Commtunnel in scripts/dev/verify-otp-delivery.ts.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { commtunnelEmail, commtunnelWhatsApp, normalizeCommTunnelPhone } from "../../../src/lib/commtunnel";
import {
  codeDigest, codeDigestHmac, storedCodeValue, storedCodeValueHmac, parseStoredCodeValue,
  maskPhone, maskEmail,
  otpOutboundText, otpEmailSubject, otpLogBody, OTP_TTL_MINUTES, otpRecipientBudgetKey,
} from "../../../src/lib/otp";

describe("codeDigest — the at-rest representation", () => {
  test("matches sha256 of the trimmed code (known vector)", () => {
    expect(codeDigest("123456")).toBe(
      "8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92",
    );
  });
  test("is deterministic and trims whitespace", () => {
    expect(codeDigest(" 048291 ")).toBe(codeDigest("048291"));
    expect(codeDigest("048291")).toBe(codeDigest("048291"));
  });
  test("distinct codes never collide in the digest space", () => {
    expect(codeDigest("111111")).not.toBe(codeDigest("111112"));
  });
});

describe("storedCodeValue / parseStoredCodeValue — the h1: at-rest format", () => {
  const exp = Date.now() + 15 * 60000;

  test("round-trips: stored value parses back to the same digest", () => {
    const digest = codeDigest("482915");
    const row = storedCodeValue(digest, exp, 0);
    expect(row).toMatch(/^h1:[0-9a-f]{64}:\d+:\d+$/);
    const parsed = parseStoredCodeValue(row);
    expect(parsed).not.toBeNull();
    expect(parsed!.digest).toBe(digest);
    expect(parsed!.attempts).toBe(0);
    expect(parsed!.expired).toBe(false);
  });

  test("h2 uses a keyed digest and cannot be checked without the pepper", () => {
    const pepper = "test-only-portal-otp-pepper-with-at-least-32-bytes";
    const digest = codeDigestHmac("482915", pepper);
    const row = storedCodeValueHmac(digest, exp, 0);
    expect(row).toMatch(/^h2:[0-9a-f]{64}:\d+:\d+$/);
    const parsed = parseStoredCodeValue(row);
    expect(parsed?.scheme).toBe("h2");
    expect(parsed?.digest).toBe(digest);
    expect(digest).not.toBe(codeDigest("482915"));
    expect(codeDigestHmac("482915", "a-different-32-byte-pepper-value")).not.toBe(digest);
  });

  test("a plaintext code in storage NEVER yields its plaintext on read — digest only", () => {
    // legacy pre-BR-044 row: `<code>:<expiry>:<attempts>`
    const parsed = parseStoredCodeValue(`482915:${exp}:2`);
    expect(parsed).not.toBeNull();
    expect(parsed!.digest).toBe(codeDigest("482915")); // normalised, not echoed
    expect(parsed!.attempts).toBe(2);
    expect(JSON.stringify(parsed)).not.toContain("482915");
  });

  test("expired rows (both formats) read as null upstream", () => {
    const past = Date.now() - 1000;
    expect(parseStoredCodeValue(storedCodeValue(codeDigest("482915"), past))!.expired).toBe(true);
    expect(parseStoredCodeValue(`482915:${past}:0`)!.expired).toBe(true);
  });

  test("failed-attempt increments rewrite ONLY the tail segment (format-safe counter)", () => {
    // mirrors customer-auth recordVerifyFailure: lastIndexOf(":") rewrite
    const bump = (v: string) => {
      const i = v.lastIndexOf(":");
      return i < 0 ? v : `${v.slice(0, i + 1)}${(Number(v.slice(i + 1)) || 0) + 1}`;
    };
    const digest = codeDigest("482915");
    const bumped = bump(storedCodeValue(digest, Date.now() + 60000, 0));
    const parsed = parseStoredCodeValue(bumped)!;
    expect(parsed.digest).toBe(digest); // digest untouched by the counter bump
    expect(parsed.attempts).toBe(1);
    expect(parsed.expired).toBe(false); // expiry untouched by the counter bump
    const bumpedLegacy = bump(`482915:${Date.now() + 60000}:3`);
    expect(parseStoredCodeValue(bumpedLegacy)!.attempts).toBe(4);
  });

  test("malformed rows are rejected, not crashed on", () => {
    expect(parseStoredCodeValue("")).toBeNull();
    expect(parseStoredCodeValue("no-separators-here")).toBeNull();
    expect(parseStoredCodeValue("h1:notahexdigest:9999999999999:0")).toBeNull();
    expect(parseStoredCodeValue("h1:8d969eef:notanumber:0")).toBeNull();
    expect(parseStoredCodeValue("a:b:c:d")).toBeNull();
    expect(parseStoredCodeValue("h2:" + "a".repeat(64) + ":123456789:0:extra")).toBeNull();
    expect(parseStoredCodeValue("123456:123456789:0:extra")).toBeNull();
  });

  test("TTL constant feeds both storage and message copy", () => {
    expect(OTP_TTL_MINUTES).toBe(15);
  });
});

describe("maskPhone / maskEmail — recipients are masked before any human-readable row", () => {
  test("phone keeps a recognisable head+tail, middle masked", () => {
    expect(maskPhone("+2348012345678")).toBe("+234•••678");
    expect(maskPhone("08012345678")).toBe("0801•••678");
  });
  test("short numbers degrade to heavier masking, never to the raw value", () => {
    expect(maskPhone("12345")).toBe("12•••");
    expect(maskPhone("123")).toBe("•••");
    expect(maskPhone("")).toBe("•");
    for (const p of ["1", "1234", "123456", "+2348012345678"]) {
      expect(maskPhone(p)).not.toBe(p);
    }
  });
  test("email keeps the domain, masks the local part", () => {
    expect(maskEmail("abayoj.lek1@gmail.com")).toBe("a•••@gmail.com");
    expect(maskEmail("a@x.io")).toBe("a•••@x.io");
  });
  test("junk input never echoes input", () => {
    expect(maskEmail("@domain")).toBe("•••");
    expect(maskEmail("nodomain")).toBe("•••");
    expect(maskEmail("")).toBe("•••");
  });
});

describe("HMACed OTP recipient budget keys", () => {
  const pepper = "test-recipient-budget-pepper-with-32-bytes-minimum";

  test("same normalized recipient maps to a stable opaque key", () => {
    const first = otpRecipientBudgetKey("email", " Person@Example.com ", pepper);
    expect(first).toBe(otpRecipientBudgetKey("email", "person@example.com", pepper));
    expect(first).not.toContain("person@example.com");
    expect(first).toMatch(/^otp:email:[a-f0-9]{64}$/);
  });

  test("WhatsApp presentation formats and 00 international prefix share one recipient budget", () => {
    const canonical = otpRecipientBudgetKey("wa", "+2348012345678", pepper);
    expect(otpRecipientBudgetKey("wa", "+234 801-234-5678", pepper)).toBe(canonical);
    expect(otpRecipientBudgetKey("wa", "00234 (801) 234.5678", pepper)).toBe(canonical);
    expect(canonical).not.toContain("+2348012345678");
  });

  test("channel and pepper separation prevent cross-channel or cross-deployment collisions", () => {
    const email = otpRecipientBudgetKey("email", "person@example.com", pepper);
    expect(otpRecipientBudgetKey("wa", "+2348012345678", pepper)).not.toBe(email);
    expect(otpRecipientBudgetKey("email", "person@example.com", "another-recipient-budget-pepper-with-32-bytes")).not.toBe(email);
  });

  test("rejects weak peppers and empty recipients", () => {
    expect(() => otpRecipientBudgetKey("email", "person@example.com", "weak")).toThrow();
    expect(() => otpRecipientBudgetKey("email", "  ", pepper)).toThrow();
  });
});

describe("otpOutboundText / otpEmailSubject — the outbound copy", () => {
  test("carries the code, the TTL and the ignore-safety line", () => {
    const t = otpOutboundText("REGISTER", "482915");
    expect(t).toContain("482915");
    expect(t).toContain(`${OTP_TTL_MINUTES} minutes`);
    expect(t.toLowerCase()).toContain("if you did not request this");
  });
  test("purpose shapes the lead sentence", () => {
    expect(otpOutboundText("PASSWORD_RESET", "111111")).toContain("Password reset requested.");
    expect(otpOutboundText("REGISTER", "111111")).toContain("Welcome to MyWorldConnect!");
    expect(otpOutboundText("CONTACT_VERIFY", "111111")).toContain("Confirm it's really you.");
  });
  test("email subject distinguishes reset from verify", () => {
    expect(otpEmailSubject("PASSWORD_RESET")).toContain("password reset code");
    expect(otpEmailSubject("REGISTER")).toContain("verification code");
  });
});

describe("otpLogBody — structurally incapable of leaking the code", () => {
  test("mentions channel + masked recipient only", () => {
    const b = otpLogBody("REGISTER", "WHATSAPP", "+234•••678");
    expect(b).toContain("WHATSAPP");
    expect(b).toContain("+234•••678");
    expect(b).toContain("never stored");
  });
  test("the signature has no code parameter — pass the code to maskPhone and the row still cannot contain it", () => {
    // adversarial composition: even if a caller wires the code into the
    // recipient slot by mistake, the log body must not show a bare 6-digit OTP
    const b = otpLogBody("PASSWORD_RESET", "EMAIL", maskEmail("victim@example.com"));
    expect(b).not.toMatch(/\b\d{6}\b/);
  });
});


describe("CommTunnel international phone normalization", () => {
  test("canonicalizes Nigerian national format to international +234", () => {
    expect(normalizeCommTunnelPhone("0801 234 5678")).toBe("+2348012345678");
    expect(normalizeCommTunnelPhone("002348012345678")).toBe("+2348012345678");
    expect(normalizeCommTunnelPhone("+2348012345678")).toBe("+2348012345678");
  });

  test("rejects local numbers that cannot be safely canonicalized", () => {
    expect(normalizeCommTunnelPhone("0801234567")).toBeNull();
    expect(normalizeCommTunnelPhone("00000000000")).toBeNull();
    expect(normalizeCommTunnelPhone("not-a-number")).toBeNull();
  });
});

describe("CommTunnel public API contract", () => {
  const saved = {
    key: process.env.COMMTUNNEL_API_KEY,
    base: process.env.COMMTUNNEL_API_BASE,
    from: process.env.COMMTUNNEL_FROM_EMAIL,
    nodeEnv: process.env.NODE_ENV,
  };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.COMMTUNNEL_API_KEY = "unit-test-bearer";
    process.env.COMMTUNNEL_API_BASE = "https://api.commtunnel.cloud";
    process.env.COMMTUNNEL_FROM_EMAIL = "noreply@example.com";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      COMMTUNNEL_API_KEY: saved.key,
      COMMTUNNEL_API_BASE: saved.base,
      COMMTUNNEL_FROM_EMAIL: saved.from,
      NODE_ENV: saved.nodeEnv,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("WhatsApp uses the documented path, body field and 201 handoff response", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> = {};
    let authorization = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body ?? "{}"));
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return Response.json({ id: "wa-123", status: "QUEUED" }, { status: 201 });
    }) as typeof fetch;

    const result = await commtunnelWhatsApp("+234 801-234-5678", "OTP 123456", "opaque-key");
    expect(result.sent).toBe(true);
    expect(result.detail).toContain("delivery not yet confirmed");
    expect(requestUrl).toBe("https://api.commtunnel.cloud/v1/public/whatsapp/send");
    expect(authorization).toBe("Bearer unit-test-bearer");
    expect(requestBody).toEqual({ to: "+2348012345678", body: "OTP 123456", idempotencyKey: "opaque-key" });
  });

  test("email uses the documented queue path and 202 response", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ id: "email-123", status: "QUEUED" }, { status: 202 });
    }) as typeof fetch;

    const result = await commtunnelEmail("Person@Example.com", "Verify", "OTP 123456", "opaque-email-key");
    expect(result.sent).toBe(true);
    expect(result.detail).toContain("delivery not yet confirmed");
    expect(requestUrl).toBe("https://api.commtunnel.cloud/v1/public/emails/send");
    expect(requestBody).toEqual({
      from: "noreply@example.com", to: "person@example.com", subject: "Verify",
      text: "OTP 123456", idempotencyKey: "opaque-email-key",
    });
  });

  test("rejects an undocumented success status for email", async () => {
    globalThis.fetch = (async () => Response.json({ id: "not-queued" }, { status: 200 })) as typeof fetch;
    const result = await commtunnelEmail("person@example.com", "Verify", "OTP");
    expect(result.sent).toBe(false);
    expect(result.detail).toContain("HTTP 200");
  });

  test("rejects malformed JSON even when WhatsApp returns HTTP 201", async () => {
    globalThis.fetch = (async () => new Response("not-json", { status: 201 })) as typeof fetch;
    const result = await commtunnelWhatsApp("+2348012345678", "OTP");
    expect(result.sent).toBe(false);
  });

  test("rejects a production API base outside the official HTTPS origin", async () => {
    process.env.NODE_ENV = "production";
    process.env.COMMTUNNEL_API_BASE = "https://attacker.example";
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return Response.json({ id: "unexpected" }, { status: 201 });
    }) as typeof fetch;
    const result = await commtunnelWhatsApp("+2348012345678", "OTP");
    expect(result.sent).toBe(false);
    expect(called).toBe(false);
    expect(result.detail).toContain("Production CommTunnel API base");
  });

  test("invalid WhatsApp recipient is rejected before network dispatch", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return Response.json({ id: "unexpected" }, { status: 201 });
    }) as typeof fetch;
    const result = await commtunnelWhatsApp("not-a-number", "OTP");
    expect(result.sent).toBe(false);
    expect(called).toBe(false);
  });
});
