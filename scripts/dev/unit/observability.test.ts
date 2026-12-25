import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fingerprintForLogs, isSensitiveLogKey, logEvent, sanitizeLogData, sanitizeUrlForLogs } from "../../../src/lib/observability";

const original = {
  enabled: process.env.HFX_LOG_ENABLED,
  httpEnabled: process.env.HFX_LOG_HTTP_ENABLED,
  stacks: process.env.HFX_LOG_STACKS,
  redact: process.env.HFX_LOG_REDACT_SENSITIVE,
  nodeEnv: process.env.NODE_ENV,
  fingerprintSecret: process.env.HFX_LOG_FINGERPRINT_SECRET,
};

afterEach(() => {
  if (original.enabled === undefined) delete process.env.HFX_LOG_ENABLED;
  else process.env.HFX_LOG_ENABLED = original.enabled;
  if (original.httpEnabled === undefined) delete process.env.HFX_LOG_HTTP_ENABLED;
  else process.env.HFX_LOG_HTTP_ENABLED = original.httpEnabled;
  if (original.stacks === undefined) delete process.env.HFX_LOG_STACKS;
  else process.env.HFX_LOG_STACKS = original.stacks;
  if (original.redact === undefined) delete process.env.HFX_LOG_REDACT_SENSITIVE;
  else process.env.HFX_LOG_REDACT_SENSITIVE = original.redact;
  if (original.nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = original.nodeEnv;
  if (original.fingerprintSecret === undefined) delete process.env.HFX_LOG_FINGERPRINT_SECRET;
  else process.env.HFX_LOG_FINGERPRINT_SECRET = original.fingerprintSecret;
});

describe("structured observability sanitization", () => {
  test("keeps authoritative log envelope fields immune to caller overrides", () => {
    process.env.HFX_LOG_ENABLED = "1";
    process.env.HFX_LOG_HTTP_ENABLED = "1";
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      logEvent("info", "http", "request.received", {
        level: "error",
        category: "security",
        event: "forged.event",
        service: "attacker-controlled",
        timestamp: "2000-01-01T00:00:00.000Z",
        pid: -1,
        requestId: "safe-correlation",
      });
      const record = JSON.parse(String(output.mock.calls[0][0]));
      expect(record.level).toBe("info");
      expect(record.category).toBe("http");
      expect(record.event).toBe("request.received");
      expect(record.service).not.toBe("attacker-controlled");
      expect(record.timestamp).not.toBe("2000-01-01T00:00:00.000Z");
      expect(record.pid).toBe(process.pid);
      expect(record.requestId).toBe("safe-correlation");
    } finally {
      output.mockRestore();
    }
  });

  test("keeps sensitive redaction enabled by default", () => {
    delete process.env.HFX_LOG_REDACT_SENSITIVE;
    const result = sanitizeLogData({ password: "hidden", url: "https://example.test/?access_token=hidden" }) as any;
    expect(result.password).toBe("[REDACTED]");
    expect(result.url.query[0].value).toBe("[REDACTED]");
  });

  test("allows explicit redaction opt-out only outside production", () => {
    process.env.NODE_ENV = "test";
    process.env.HFX_LOG_REDACT_SENSITIVE = "0";
    const result = sanitizeLogData({ password: "visible", authorization: "Bearer visible-token", url: "https://example.test/?access_token=visible" }) as any;
    expect(result.password).toBe("visible");
    expect(result.authorization).toBe("Bearer visible-token");
    expect(result.url.query[0].value).toBe("visible");
  });


  test("exports the same sensitive-key and URL sanitizer for route diagnostics", () => {
    process.env.NODE_ENV = "production";
    expect(isSensitiveLogKey("email")).toBe(true);
    expect(isSensitiveLogKey("popup")).toBe(false);
    const safe = sanitizeUrlForLogs("https://example.test/login?email=person%40example.test&popup=true") as any;
    expect(safe.query[0].key).toBe("[REDACTED_KEY]");
    expect(safe.query[0].value).toBe("[REDACTED]");
    expect(safe.query[1]).toMatchObject({ key: "popup", value: "true" });
  });

  test("uses a dedicated HMAC secret for stable non-reversible log fingerprints", () => {
    delete process.env.HFX_LOG_FINGERPRINT_SECRET;
    expect(fingerprintForLogs("subscriber-123")).toBeNull();
    process.env.HFX_LOG_FINGERPRINT_SECRET = "a".repeat(64);
    const first = fingerprintForLogs("subscriber-123");
    const repeat = fingerprintForLogs("subscriber-123");
    const other = fingerprintForLogs("subscriber-456");
    expect(first).toHaveLength(16);
    expect(repeat).toBe(first);
    expect(other).not.toBe(first);
  });

  test("never permits sensitive redaction to be disabled in production", () => {
    process.env.NODE_ENV = "production";
    process.env.HFX_LOG_REDACT_SENSITIVE = "0";
    const result = sanitizeLogData({ password: "must-not-escape", url: "https://example.test/?access_token=must-not-escape" }) as any;
    expect(result.password).toBe("[REDACTED]");
    expect(result.url.query[0].value).toBe("[REDACTED]");
  });

  test("bounds URL query enumeration and redacts sensitive parameter names", () => {
    const params = new URLSearchParams();
    for (let i = 0; i < 110; i++) params.append(i === 0 ? "email" : "k", String(i));
    const result = sanitizeLogData({ url: `https://example.test/path?${params.toString()}` }) as any;
    expect(result.url.query).toHaveLength(100);
    expect(result.url.queryTruncated).toBe(true);
    expect(result.url.query[0].key).toBe("[REDACTED_KEY]");
  });

  test("redacts IPv4 and IPv6 literals from URL origins", () => {
    const ipv4 = sanitizeLogData({ url: "http://10.22.32.10:8080/login" }) as any;
    const ipv6 = sanitizeLogData({ url: "http://[2001:db8::1]:8080/login" }) as any;
    expect(ipv4.url.origin).toBe("http://[REDACTED_HOST]:8080");
    expect(ipv6.url.origin).toBe("http://[REDACTED_HOST]:8080");
  });

  test("redacts dynamic path segments and fingerprints oversized URLs", () => {
    const pathResult = sanitizeLogData({ url: "https://example.test/reset/12345678901234567890" }) as any;
    expect(pathResult.url.pathname).toBe("/reset/[REDACTED_SEGMENT]");
    const networkPath = sanitizeLogData({ url: "https://example.test/devices/AA:BB:CC:DD:EE:FF/10.0.0.2" }) as any;
    expect(networkPath.url.pathname).toBe("/devices/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]");
    process.env.HFX_LOG_FINGERPRINT_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const large = sanitizeLogData({ url: `https://example.test/?q=${"x".repeat(5000)}` }) as any;
    expect(large.url.value).toBe("[URL_TOO_LARGE]");
    expect(large.url.fingerprint).toHaveLength(16);
  });

  test("bounds object traversal without materializing every property", () => {
    const source: Record<string, number> = {};
    for (let i = 0; i < 150; i++) source["field" + i] = i;
    const result = sanitizeLogData(source) as Record<string, number>;
    expect(Object.keys(result)).toHaveLength(100);
    expect(result.field99).toBe(99);
    expect(result.field100).toBeUndefined();
  });

  test("redacts inline bearer tokens and key-value credentials", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({ message: "Authorization: Bearer abc.def token=xyz password=hunter2 api_key=key123" }) as any;
    expect(result.message).not.toContain("abc.def");
    expect(result.message).not.toContain("xyz");
    expect(result.message).not.toContain("hunter2");
    expect(result.message).not.toContain("key123");
    expect(result.message).toContain("[REDACTED]");
  });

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
    expect(nested.query.find((item: any) => item.value === "[REDACTED]").key).toBe("[REDACTED_KEY]");
    expect(nested.query.find((item: any) => item.key === "popup").value).toBe("true");
  });

  test("redacts personal identifiers and provider references from diagnostic URLs", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://provider.example/callback?email=person%40example.com&phone=08012345678&mac=AA%3ABB%3ACC%3ADD%3AEE%3AFF&reference=payment-123&state=ready",
    }) as any;
    const values = result.url.query.map((item: any) => [item.key, item.value]);
    expect(values.filter(([key]) => key === "[REDACTED_KEY]")).toHaveLength(4);
    expect(values.filter(([key, value]) => key === "[REDACTED_KEY]" && value === "[REDACTED]")).toHaveLength(4);
    expect(values).toContainEqual(["state", "ready"]);
  });

  test("redacts subscriber and network identifiers from diagnostic URLs", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://nas.example/login?username=HFXV-1234&callingStationId=AA%3ABB%3ACC%3ADD%3AEE%3AFF&calledStationId=SSID&ipAddress=10.0.0.2&state=ready",
    }) as any;
    const values = result.url.query.map((item: any) => [item.key, item.value]);
    expect(values.filter(([key]) => key === "[REDACTED_KEY]")).toHaveLength(4);
    expect(values.filter(([key, value]) => key === "[REDACTED_KEY]" && value === "[REDACTED]")).toHaveLength(4);
    expect(values).toContainEqual(["state", "ready"]);
  });

  test("does not retain length or encoding metadata for redacted URL values", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://nas.example/login?username=HFXV-1234&state=ready",
    }) as any;
    const username = result.url.query[0];
    const state = result.url.query[1];
    expect(username).toEqual({
      key: "[REDACTED_KEY]",
      value: "[REDACTED]",
      length: null,
      encodedNewline: null,
      doubleEncoded: null,
    });
    expect(state.length).toBe(5);
    expect(state.encodedNewline).toBe(false);
    expect(state.doubleEncoded).toBe(false);
  });

  test("encodes malformed URLs as fingerprints, not raw values", () => {
    const result = sanitizeLogData({ url: "https://bad host.test/?dst=private" }) as { url: { value: string; fingerprint: string } };
    expect(result.url.value).toBe("[UNPARSEABLE_URL]");
    expect(result.url.fingerprint).toHaveLength(16);
  });
});