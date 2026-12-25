import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { logEvent, sanitizeLogData } from "../../../src/lib/observability";

const original = {
  enabled: process.env.HFX_LOG_ENABLED,
  httpEnabled: process.env.HFX_LOG_HTTP_ENABLED,
  stacks: process.env.HFX_LOG_STACKS,
  redact: process.env.HFX_LOG_REDACT_SENSITIVE,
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

  test("allows explicit redaction opt-out for controlled diagnostics", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "0";
    const result = sanitizeLogData({ password: "visible", authorization: "Bearer visible-token", url: "https://example.test/?access_token=visible" }) as any;
    expect(result.password).toBe("visible");
    expect(result.authorization).toBe("Bearer visible-token");
    expect(result.url.query[0].value).toBe("visible");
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
    expect(nested.query.find((item: any) => item.key === "access_token").value).toBe("[REDACTED]");
    expect(nested.query.find((item: any) => item.key === "popup").value).toBe("true");
  });

  test("redacts personal identifiers and provider references from diagnostic URLs", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://provider.example/callback?email=person%40example.com&phone=08012345678&mac=AA%3ABB%3ACC%3ADD%3AEE%3AFF&reference=payment-123&state=ready",
    }) as any;
    const values = result.url.query.map((item: any) => [item.key, item.value]);
    expect(values).toContainEqual(["email", "[REDACTED]"]);
    expect(values).toContainEqual(["phone", "[REDACTED]"]);
    expect(values).toContainEqual(["mac", "[REDACTED]"]);
    expect(values).toContainEqual(["reference", "[REDACTED]"]);
    expect(values).toContainEqual(["state", "ready"]);
  });

  test("redacts subscriber and network identifiers from diagnostic URLs", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://nas.example/login?username=HFXV-1234&callingStationId=AA%3ABB%3ACC%3ADD%3AEE%3AFF&calledStationId=SSID&ipAddress=10.0.0.2&state=ready",
    }) as any;
    const values = result.url.query.map((item: any) => [item.key, item.value]);
    expect(values).toContainEqual(["username", "[REDACTED]"]);
    expect(values).toContainEqual(["callingStationId", "[REDACTED]"]);
    expect(values).toContainEqual(["calledStationId", "[REDACTED]"]);
    expect(values).toContainEqual(["ipAddress", "[REDACTED]"]);
    expect(values).toContainEqual(["state", "ready"]);
  });

  test("does not retain length or encoding metadata for redacted URL values", () => {
    process.env.HFX_LOG_REDACT_SENSITIVE = "1";
    const result = sanitizeLogData({
      url: "https://nas.example/login?username=HFXV-1234&state=ready",
    }) as any;
    const username = result.url.query.find((item: any) => item.key === "username");
    const state = result.url.query.find((item: any) => item.key === "state");
    expect(username).toEqual({
      key: "username",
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
