import { afterEach, describe, expect, test } from "bun:test";
import { sanitizeLogData } from "../../../src/lib/observability";

const original = {
  enabled: process.env.HFX_LOG_ENABLED,
  stacks: process.env.HFX_LOG_STACKS,
};

afterEach(() => {
  if (original.enabled === undefined) delete process.env.HFX_LOG_ENABLED;
  else process.env.HFX_LOG_ENABLED = original.enabled;
  if (original.stacks === undefined) delete process.env.HFX_LOG_STACKS;
  else process.env.HFX_LOG_STACKS = original.stacks;
});

describe("structured observability sanitization", () => {
  test("preserves ordinary URL query values and duplicate parameters", () => {
    const result = sanitizeLogData({
      url: "https://gateway.example/login?dst=https%253A%252F%252Fexample.com&popup=true&popup=false",
    }) as { url: { query: Array<{ key: string; value: string }> } };
    expect(result.url.query).toEqual([
      { key: "dst", value: "https%3A%2F%2Fexample.com", length: 25, encodedNewline: false, doubleEncoded: true },
      { key: "popup", value: "true", length: 4, encodedNewline: false, doubleEncoded: false },
      { key: "popup", value: "false", length: 5, encodedNewline: false, doubleEncoded: false },
    ]);
  });

  test("redacts credentials in nested objects and sensitive query keys", () => {
    const result = sanitizeLogData({
      password: "never-log",
      nested: { authorization: "Bearer abc", otp: "123456" },
      url: "https://example.test/callback?state=ready&access_token=never-log",
    }) as Record<string, any>;
    expect(result.password).toBe("[REDACTED]");
    expect(result.nested.authorization).toBe("[REDACTED]");
    expect(result.nested.otp).toBe("[REDACTED]");
    expect(result.url.query[0].value).toBe("ready");
    expect(result.url.query[1].value).toBe("[REDACTED]");
  });

  test("encodes malformed URLs as fingerprints, not raw values", () => {
    const result = sanitizeLogData({ url: "https://bad host.test/?dst=private" }) as { url: { value: string; fingerprint: string } };
    expect(result.url.value).toBe("[UNPARSEABLE_URL]");
    expect(result.url.fingerprint).toHaveLength(16);
  });
});
