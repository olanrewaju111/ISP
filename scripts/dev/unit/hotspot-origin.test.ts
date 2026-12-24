import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { isTrustedHotspotOrigin } from "@/lib/hotspot-origin";

const originalNodeEnv = process.env.NODE_ENV;
const originalPublicBaseUrl = process.env.HFX_PUBLIC_BASE_URL;

beforeEach(() => {
  delete process.env.HFX_PUBLIC_BASE_URL;
});

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalPublicBaseUrl === undefined) delete process.env.HFX_PUBLIC_BASE_URL;
  else process.env.HFX_PUBLIC_BASE_URL = originalPublicBaseUrl;
});

function request(origin?: string, secFetchSite?: string, requestUrl = "https://app.internal/api/test"): NextRequest {
  const headers = new Headers();
  if (origin !== undefined) headers.set("origin", origin);
  if (secFetchSite !== undefined) headers.set("sec-fetch-site", secFetchSite);
  return new NextRequest(requestUrl, { headers });
}

describe("captive portal origin policy", () => {
  test("accepts the deployed portal hosts only on their default ports", () => {
    process.env.NODE_ENV = "production";
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.heedfx.com"))).toBe(true);
    expect(isTrustedHotspotOrigin(request("https://gateway.int.heedfx.com"))).toBe(true);
    expect(isTrustedHotspotOrigin(request("https://portal.int.heedfx.com"))).toBe(true);
    expect(isTrustedHotspotOrigin(request("https://agent.int.heedfx.com"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("https://admin.int.heedfx.com"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.myworldconnect.com"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.heedfx.com:8443"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("http://hotspot.int.heedfx.com"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("https://evil.example"))).toBe(false);
    expect(isTrustedHotspotOrigin(request("https://evil.example", undefined, "https://evil.example/api/test"))).toBe(false);
  });

  test("accepts the configured public origin and exact same origin", () => {
    process.env.NODE_ENV = "production";
    process.env.HFX_PUBLIC_BASE_URL = "https://hotspot.int.heedfx.com";
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.heedfx.com"))).toBe(true);
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.heedfx.com", undefined, "https://hotspot.int.heedfx.com/api/test"))).toBe(true);
  });

  test("rejects cross-site Fetch Metadata even when Origin is otherwise trusted", () => {
    process.env.NODE_ENV = "production";
    expect(isTrustedHotspotOrigin(request("https://hotspot.int.heedfx.com", "cross-site"))).toBe(false);
  });

  test("allows loopback origins only outside production", () => {
    process.env.NODE_ENV = "test";
    expect(isTrustedHotspotOrigin(request("http://localhost:3000"))).toBe(true);
    process.env.NODE_ENV = "production";
    expect(isTrustedHotspotOrigin(request("http://localhost:3000"))).toBe(false);
  });

  test("allows origin-less native clients unless Fetch Metadata says cross-site", () => {
    process.env.NODE_ENV = "production";
    expect(isTrustedHotspotOrigin(request())).toBe(true);
    expect(isTrustedHotspotOrigin(request(undefined, "cross-site"))).toBe(false);
  });
});
