import { describe, expect, test } from "bun:test";
import { readRequestBodyBounded } from "../../../src/lib/bounded-request-body";

describe("readRequestBodyBounded", () => {
  test("accepts a body exactly at the configured limit", async () => {
    const request = new Request("http://localhost/upload", {
      method: "POST",
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(Array.from(await readRequestBodyBounded(request, 4))).toEqual([1, 2, 3, 4]);
  });

  test("rejects an oversized declared Content-Length before reading", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const request = new Request("http://localhost/upload", {
      method: "POST",
      body,
      // @ts-expect-error Node's RequestInit requires duplex for stream bodies.
      duplex: "half",
    });
    request.headers.set("content-length", "100");
    await expect(readRequestBodyBounded(request, 10)).rejects.toThrow("exceeds the permitted size");
    expect(pulled).toBe(false);
  });

  test("counts chunked streams and rejects them when they exceed the limit", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(6));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const request = new Request("http://localhost/upload", {
      method: "POST",
      body,
      // @ts-expect-error Node's RequestInit requires duplex for stream bodies.
      duplex: "half",
    });
    await expect(readRequestBodyBounded(request, 10)).rejects.toThrow("exceeds the permitted size");
    expect(cancelled).toBe(true);
  });

  test("rejects malformed Content-Length", async () => {
    const request = new Request("http://localhost/upload", {
      method: "POST",
      body: new Uint8Array([1]),
    });
    request.headers.set("content-length", "not-a-number");
    await expect(readRequestBodyBounded(request, 10)).rejects.toThrow("Invalid Content-Length");
  });
});
