import { describe, expect, test } from "bun:test";
import { readBoundedRawText } from "../../../src/lib/bounded-raw-body";
import { RequestBodyTooLargeError } from "../../../src/lib/bounded-json";

describe("bounded raw webhook body reader", () => {
  test("preserves exact JSON text including whitespace and trailing newline", async () => {
    const raw = '{ "event" : "payment.success", "amount" : 1250 }\n';
    const request = new Request("https://example.test/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    await expect(readBoundedRawText(request, 1024)).resolves.toBe(raw);
  });

  test("enforces the limit using UTF-8 bytes rather than JavaScript characters", async () => {
    const request = new Request("https://example.test/webhook", {
      method: "POST",
      body: "€".repeat(4),
    });
    await expect(readBoundedRawText(request, 11)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects declared content length above the limit before reading", async () => {
    const request = new Request("https://example.test/webhook", {
      method: "POST",
      headers: { "content-length": "2048" },
      body: "x".repeat(2048),
    });
    await expect(readBoundedRawText(request, 1024)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects chunked bodies that exceed the limit", async () => {
    const request = new Request("https://example.test/webhook", {
      method: "POST",
      body: "x".repeat(2048),
    });
    await expect(readBoundedRawText(request, 1024)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects invalid UTF-8 rather than altering signed content", async () => {
    const request = new Request("https://example.test/webhook", {
      method: "POST",
      body: new Uint8Array([0xc3, 0x28]),
    });
    await expect(readBoundedRawText(request, 1024)).rejects.toThrow();
  });

  test("returns an empty string for a bodyless request", async () => {
    const request = new Request("https://example.test/webhook", { method: "POST" });
    await expect(readBoundedRawText(request, 1024)).resolves.toBe("");
  });
});
