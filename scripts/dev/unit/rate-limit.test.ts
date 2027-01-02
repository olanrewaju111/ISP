// Unit tests — rate-limit verdicts (fixed-window, in-memory store) and the
// RESP2 wire codec used by the Redis-backed production store (src/lib/resp.ts).
// The Redis client itself is env-gated (REDIS_URL) and integration-tested in
// the production compose stack; here the protocol codec and verdict contract
// are locked at unit level.
import { afterEach, describe, expect, test, beforeEach } from "bun:test";
import { createServer } from "node:net";
import { enforceRateLimitStrict, rateLimit, resetRateLimiter } from "@/lib/rate-limit";
import { encodeCommand, parseRedisUrl, RedisClient, RespParser } from "@/lib/resp";
import { readJsonObject, RequestBodyTooLargeError } from "@/lib/bounded-json";

describe("rateLimit (memory store)", () => {
  beforeEach(() => resetRateLimiter());

  test("allows up to the limit, then blocks with retryAfter", () => {
    const key = "login:test-allow";
    for (let i = 0; i < 3; i++) {
      const v = rateLimit(key, 3);
      expect(v.ok).toBe(true);
    }
    const blocked = rateLimit(key, 3);
    expect(blocked.ok).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
  });

  test("buckets are independent per key", () => {
    expect(rateLimit("k-a", 1).ok).toBe(true);
    expect(rateLimit("k-a", 1).ok).toBe(false);
    expect(rateLimit("k-b", 1).ok).toBe(true);
  });

  test("window expiry resets the bucket", async () => {
    const key = "login:test-window";
    expect(rateLimit(key, 1, 30).ok).toBe(true);
    expect(rateLimit(key, 1, 30).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(rateLimit(key, 1, 30).ok).toBe(true);
  });
});

describe("strict security-sensitive rate limiting", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRedisUrl = process.env.REDIS_URL;
  const originalHfxRedisUrl = process.env.HFX_REDIS_URL;

  beforeEach(() => {
    resetRateLimiter();
    delete process.env.REDIS_URL;
    delete process.env.HFX_REDIS_URL;
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
    if (originalHfxRedisUrl === undefined) delete process.env.HFX_REDIS_URL;
    else process.env.HFX_REDIS_URL = originalHfxRedisUrl;
    resetRateLimiter();
  });

  test("fails closed in production when shared Redis is not configured", async () => {
    process.env.NODE_ENV = "production";
    await expect(enforceRateLimitStrict("strict-prod-no-redis", 5)).rejects.toMatchObject({
      code: "RATE_LIMIT_UNAVAILABLE",
      status: 503,
    });
  });

  test("fails closed when Redis is configured but unreachable", async () => {
    process.env.NODE_ENV = "production";
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    await expect(enforceRateLimitStrict("strict-prod-redis-down", 5)).rejects.toMatchObject({
      code: "RATE_LIMIT_UNAVAILABLE",
      status: 503,
    });
  });

  test("uses bounded memory limits in local development without Redis", async () => {
    process.env.NODE_ENV = "test";
    await expect(enforceRateLimitStrict("strict-local-memory", 1)).resolves.toBeUndefined();
    await expect(enforceRateLimitStrict("strict-local-memory", 1)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
    });
  });
});

describe("RESP codec", () => {
  test("encodes arrays of bulk strings", () => {
    const wire = encodeCommand(["INCR", "hfx:rl:login:a"]).toString("ascii");
    expect(wire).toBe("*2\r\n$4\r\nINCR\r\n$14\r\nhfx:rl:login:a\r\n");
  });

  test("parses integer, simple, bulk, null and error replies", () => {
    const p = new RespParser();
    p.push(Buffer.from(":5\r\n+PONG\r\n$3\r\nabc\r\n$-1\r\n-ERR bad\r\n"));
    const replies = p.drain();
    expect(replies).toEqual([5, "PONG", Buffer.from("abc"), null, new Error("ERR bad")]);
    expect(p.pending).toBe(0);
  });

  test("handles chunked arrival (partial frames held back)", () => {
    const p = new RespParser();
    p.push(Buffer.from("$1\r")); // header incomplete (no LF yet)
    expect(p.drain()).toEqual([]);
    p.push(Buffer.from("\n")); // header complete, payload byte missing
    expect(p.drain()).toEqual([]);
    p.push(Buffer.from("a")); // payload byte present, trailing CRLF missing
    expect(p.drain()).toEqual([]);
    p.push(Buffer.from("\r\n")); // frame complete
    expect(p.drain()).toEqual([Buffer.from("a")]);
    expect(p.pending).toBe(0);
  });

  test("parses nested integer arrays returned by atomic Lua scripts", () => {
    const p = new RespParser();
    p.push(Buffer.from("*2\r\n:11\r\n:61\r\n"));
    expect(p.drain()).toEqual([[11, 61]]);
  });

  test("encodes EVAL with explicit key count and arguments", () => {
    const wire = encodeCommand(["EVAL", "return 1", 2, "key:a", "key:b", 60000]).toString("ascii");
    expect(wire).toBe("*6\r\n$4\r\nEVAL\r\n$8\r\nreturn 1\r\n$1\r\n2\r\n$5\r\nkey:a\r\n$5\r\nkey:b\r\n$5\r\n60000\r\n");
  });

  test("parses arrays (e.g. KEYS-style replies)", () => {
    const p = new RespParser();
    p.push(Buffer.from("*2\r\n$1\r\na\r\n$1\r\nb\r\n"));
    expect(p.drain()).toEqual([[Buffer.from("a"), Buffer.from("b")]]);
  });
});

describe("RedisClient connection recovery", () => {
  test("a command timeout aborts the stream and prevents late replies corrupting later commands", async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      const connectionNumber = connections;
      let delayed = false;
      socket.on("data", () => {
        if (connectionNumber === 1) {
          if (!delayed) {
            delayed = true;
            setTimeout(() => {
              if (!socket.destroyed) socket.write("+LATE\r\n");
            }, 80);
          }
          return;
        }
        socket.write("+PONG\r\n");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test Redis server did not bind a TCP port");
    const client = new RedisClient({ host: "127.0.0.1", port: address.port }, 25);

    try {
      const timedOut = await Promise.allSettled([client.ping(), client.ping()]);
      expect(timedOut.every((result) => result.status === "rejected")).toBe(true);
      expect(timedOut.filter((result) => result.status === "rejected")
        .every((result) => result.status === "rejected" && /timed out/.test(result.reason.message))).toBe(true);
      await expect(client.ping()).resolves.toBe("PONG");
      expect(connections).toBe(2);
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("parseRedisUrl", () => {
  test("host/port defaults and explicit values", () => {
    expect(parseRedisUrl("redis://localhost:6379")).toEqual({ host: "localhost", port: 6379 });
    expect(parseRedisUrl("redis://r.internal")).toEqual({ host: "r.internal", port: 6379 });
  });
  test("password and db extraction", () => {
    expect(parseRedisUrl("redis://:secret@redis:6380/2")).toEqual({ host: "redis", port: 6380, password: "secret", db: 2 });
  });
  test("rejects non-redis schemes and TLS (documented limitation)", () => {
    expect(() => parseRedisUrl("http://nope")).toThrow();
    expect(() => parseRedisUrl("rediss://secure")).toThrow(/TLS/);
  });
});


describe("bounded JSON request reader", () => {
  test("accepts a JSON object at the exact byte limit", async () => {
    const body = '{"code":"ABC"}';
    await expect(readJsonObject(new Request("http://localhost", { method: "POST", body }), Buffer.byteLength(body)))
      .resolves.toEqual({ code: "ABC" });
  });

  test("rejects a body that exceeds the streaming byte limit", async () => {
    const body = '{"code":"ABCD"}';
    await expect(readJsonObject(new Request("http://localhost", { method: "POST", body }), 10))
      .rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects malformed JSON and non-object JSON", async () => {
    await expect(readJsonObject(new Request("http://localhost", { method: "POST", body: "{" }), 32))
      .rejects.toThrow();
    await expect(readJsonObject(new Request("http://localhost", { method: "POST", body: '["x"]' }), 32))
      .rejects.toThrow("Request body must be a JSON object");
  });

  test("rejects invalid UTF-8 instead of silently replacing bytes", async () => {
    const body = new Uint8Array([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d]);
    await expect(readJsonObject(new Request("http://localhost", { method: "POST", body }), 32))
      .rejects.toThrow();
  });

  test("rejects an oversized declared Content-Length before reading the body", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); },
    });
    const request = new Request("http://localhost", {
      method: "POST",
      headers: { "content-length": "16385" },
      body,
      // Bun/Node require duplex for streaming request bodies.
      duplex: "half",
    } as RequestInit);
    await expect(readJsonObject(request, 16 * 1024)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("enforces the byte limit on chunked bodies without Content-Length", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code":'));
        controller.enqueue(new TextEncoder().encode('"TOO-LONG"}'));
        controller.close();
      },
    });
    const request = new Request("http://localhost", { method: "POST", body, duplex: "half" } as RequestInit);
    await expect(readJsonObject(request, 8)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects invalid byte limits", async () => {
    const request = new Request("http://localhost", { method: "POST", body: "{}" });
    await expect(readJsonObject(request, 0)).rejects.toThrow(RangeError);
  });
});
