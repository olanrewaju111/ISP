import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { ApiError, assertBrowserMutationOrigin } from "@/lib/api";

describe("cookie-authenticated browser mutation origin policy", () => {
  test("accepts a same-origin mutation", () => {
    const req = new NextRequest("https://portal.example.test/api/mobile/wallet/fund", {
      method: "POST",
      headers: { origin: "https://portal.example.test", "sec-fetch-site": "same-origin" },
    });
    expect(() => assertBrowserMutationOrigin(req)).not.toThrow();
  });

  test("accepts the public HTTPS origin when the request carries trusted reverse-proxy metadata", () => {
    const req = new NextRequest("https://admin.int.heedfx.com/api/advertising", {
      method: "POST",
      headers: {
        origin: "https://admin.int.heedfx.com",
        "sec-fetch-site": "same-origin",
        host: "admin.int.heedfx.com",
        "x-forwarded-host": "admin.int.heedfx.com",
        "x-forwarded-proto": "https",
      },
    });
    expect(req.nextUrl.origin).toBe("https://admin.int.heedfx.com");
    expect(() => assertBrowserMutationOrigin(req)).not.toThrow();
  });

  test("rejects a sibling-subdomain origin even when it is same-site", () => {
    const req = new NextRequest("https://portal.example.test/api/mobile/wallet/fund", {
      method: "POST",
      headers: { origin: "https://evil.example.test", "sec-fetch-site": "same-site" },
    });
    expect(() => assertBrowserMutationOrigin(req)).toThrow(ApiError);
  });

  test("rejects missing and malformed origins", () => {
    const missing = new NextRequest("https://portal.example.test/api/mobile/wallet/fund", { method: "POST" });
    const malformed = new NextRequest("https://portal.example.test/api/mobile/wallet/fund", {
      method: "POST", headers: { origin: "not a URL" },
    });
    expect(() => assertBrowserMutationOrigin(missing)).toThrow(ApiError);
    expect(() => assertBrowserMutationOrigin(malformed)).toThrow(ApiError);
  });

  test("rejects cross-site fetch metadata even if Origin is forged to match", () => {
    const req = new NextRequest("https://portal.example.test/api/mobile/wallet/fund", {
      method: "POST",
      headers: { origin: "https://portal.example.test", "sec-fetch-site": "cross-site" },
    });
    expect(() => assertBrowserMutationOrigin(req)).toThrow(ApiError);
  });

  test("does not impose browser origin requirements on safe methods", () => {
    const req = new NextRequest("https://portal.example.test/api/mobile/home", { method: "GET" });
    expect(() => assertBrowserMutationOrigin(req)).not.toThrow();
  });
});
