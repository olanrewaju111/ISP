import { describe, expect, test } from "bun:test";
import { readJsonObject, RequestBodyTooLargeError } from "../../../src/lib/bounded-json";

describe("bounded JSON request parsing", () => {
  test("accepts a valid JSON object within the byte limit", async () => {
    const request = new Request("https://example.test/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "HFXV-1234-5678-90AB", mac: "AA:BB:CC:DD:EE:FF" }),
    });
    await expect(readJsonObject(request, 1024)).resolves.toEqual({
      code: "HFXV-1234-5678-90AB",
      mac: "AA:BB:CC:DD:EE:FF",
    });
  });

  test("rejects a declared content length above the limit before reading", async () => {
    const request = new Request("https://example.test/api", {
      method: "POST",
      headers: { "content-length": "2048" },
      body: "x".repeat(2048),
    });
    await expect(readJsonObject(request, 1024)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects chunked bodies that exceed the limit", async () => {
    const request = new Request("https://example.test/api", {
      method: "POST",
      body: JSON.stringify({ payload: "x".repeat(2048) }),
    });
    await expect(readJsonObject(request, 1024)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test("rejects arrays, primitives and malformed JSON", async () => {
    for (const body of ["[]", "null", '"text"', "{"]) {
      const request = new Request("https://example.test/api", { method: "POST", body });
      await expect(readJsonObject(request, 1024)).rejects.toBeInstanceOf(Error);
    }
  });
});
