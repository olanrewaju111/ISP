import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  deleteAdCreative,
  getAdCreative,
  headAdCreative,
  isSeaweedFsStorageEnabled,
  putAdCreative,
} from "@/lib/seaweedfs-s3";

const envKeys = [
  "AD_CREATIVE_STORAGE_DRIVER",
  "SEAWEEDFS_S3_ENDPOINT",
  "SEAWEEDFS_S3_BUCKET",
  "SEAWEEDFS_S3_ACCESS_KEY",
  "SEAWEEDFS_S3_SECRET_KEY",
  "SEAWEEDFS_S3_REGION",
] as const;
const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.AD_CREATIVE_STORAGE_DRIVER = "seaweedfs";
  process.env.SEAWEEDFS_S3_ENDPOINT = "http://seaweedfs:8333";
  process.env.SEAWEEDFS_S3_BUCKET = "mwc-ad-creatives";
  process.env.SEAWEEDFS_S3_ACCESS_KEY = "test-access-key";
  process.env.SEAWEEDFS_S3_SECRET_KEY = "test-secret-key-not-real";
  process.env.SEAWEEDFS_S3_REGION = "us-east-1";
});

afterEach(() => {
  for (const key of envKeys) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
});

describe("SeaweedFS S3 adapter", () => {
  const key = "ad-0123456789abcdef.webp";

  test("enables only when the Compose storage driver explicitly selects SeaweedFS", () => {
    expect(isSeaweedFsStorageEnabled()).toBe(true);
    process.env.AD_CREATIVE_STORAGE_DRIVER = "local";
    expect(isSeaweedFsStorageEnabled()).toBe(false);
  });

  test("PUT uses a private path-style bucket URL and SigV4 authorization", async () => {
    let capturedUrl = "";
    let capturedHeaders = new Headers();
    let capturedBody = new Uint8Array();
    let capturedRedirect: RequestRedirect | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = new Uint8Array(init?.body as ArrayBuffer);
      capturedRedirect = init?.redirect;
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    const payload = new Uint8Array([1, 2, 3, 4]);
    await putAdCreative(key, payload);
    expect(capturedUrl).toBe("http://seaweedfs:8333/mwc-ad-creatives/ad-0123456789abcdef.webp");
    expect(capturedHeaders.get("authorization")).toContain("AWS4-HMAC-SHA256 Credential=test-access-key/");
    expect(capturedHeaders.get("authorization")).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date");
    expect(capturedHeaders.get("x-amz-content-sha256")).toBeTruthy();
    expect(capturedHeaders.get("authorization")).not.toContain("test-secret-key-not-real");
    expect(Array.from(capturedBody)).toEqual([1, 2, 3, 4]);
    expect(capturedRedirect).toBe("error");
  });

  test("rejects oversized writes before making a network request", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    await expect(putAdCreative(key, new Uint8Array(2 * 1024 * 1024 + 1)))
      .rejects.toThrow("exceeds the supported 2 MiB size limit");
    expect(called).toBe(false);
  });

  test("GET returns object bytes and treats a missing key as absent", async () => {
    globalThis.fetch = (async () => new Response(new Uint8Array([7, 8, 9]), { status: 200 })) as typeof fetch;
    expect(Array.from((await getAdCreative(key)) ?? [])).toEqual([7, 8, 9]);
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    expect(await getAdCreative(key)).toBeNull();
  });

  test("HEAD and DELETE handle absent objects without treating 404 as a storage outage", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    expect(await headAdCreative(key)).toBe(false);
    await expect(deleteAdCreative(key)).resolves.toBeUndefined();
  });

  test("rejects oversized stored objects before buffering them", async () => {
    globalThis.fetch = (async () => new Response(null, {
      status: 200,
      headers: { "content-length": String(2 * 1024 * 1024 + 1) },
    })) as typeof fetch;
    await expect(getAdCreative(key)).rejects.toThrow("exceeds the supported size limit");
    await expect(headAdCreative(key)).rejects.toThrow("exceeds the supported size limit");
  });

  test("caps streamed GET responses even when Content-Length is absent", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;

    await expect(getAdCreative(key)).rejects.toThrow("exceeds the supported size limit");
    expect(cancelled).toBe(true);
  });

  test("rejects untrusted object keys before making a network request", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    await expect(getAdCreative("../outside.webp")).rejects.toThrow("Invalid advertising creative object key");
    expect(called).toBe(false);
  });

  test("fails closed when storage credentials are missing", async () => {
    delete process.env.SEAWEEDFS_S3_SECRET_KEY;
    await expect(headAdCreative(key)).rejects.toThrow("not fully configured");
  });
});
