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
    }) as { url: { query: Array<{ key: string; value: any }> } };
    expect(result.url.query).toEqual([
      { key: "dst", value: { origin: "https://example.com", pathname: "/", query: [], queryTruncated: false, hashPresent: false }, length: 25, encodedNewline: false, doubleEncoded: true },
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

  test("redacts secrets nested inside double-encoded redirect destinations", () => {
    const destination = encodeURIComponent(encodeURIComponent("https://portal.example/return?state=ok&access_token=private&popup=true"));
    const result = sanitizeLogData({ location: `https://nas.example/login?dst=${destination}` }) as any;
    const nested = result.location.query[0].value;
    expect(nested.origin).toBe("https://portal.example");
    expect(nested.query.find((item: any) => item.key === "state").value).toBe("ok");
    expect(nested.query.find((item: any) => item.key === "access_token").value).toBe("[REDACTED]");
    expect(nested.query.find((item: any) => item.key === "popup").value).toBe("true");
  });

  test("encodes malformed URLs as fingerprints, not raw values", () => {
    const result = sanitizeLogData({ url: "https://bad host.test/?dst=private" }) as { url: { value: string; fingerprint: string } };
    expect(result.url.value).toBe("[UNPARSEABLE_URL]");
    expect(result.url.fingerprint).toHaveLength(16);
  });
});
