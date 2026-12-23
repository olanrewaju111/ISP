import { afterEach, describe, expect, test } from "bun:test";
import { validateAdapterBaseUri } from "@/app/api/network/route";

const originalNodeEnv = process.env.NODE_ENV;
const originalLoopback = process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalLoopback === undefined) delete process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS;
  else process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS = originalLoopback;
});

describe("NAS management URL allowlist", () => {
  test("allows HTTPS only when URL host is exactly the registered NAS IPv4", () => {
    process.env.NODE_ENV = "production";
    expect(validateAdapterBaseUri("https://10.22.32.1", "10.22.32.1")).toBe("https://10.22.32.1");
  });

  test("rejects a different private address even though it is RFC1918", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("https://10.22.32.2", "10.22.32.1")).toThrow(/exactly match/);
  });

  test("rejects hostnames and DNS aliases", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("https://router.internal.example", "10.22.32.1")).toThrow(/DNS names/);
  });

  test("rejects HTTP for non-loopback NAS management", () => {
    process.env.NODE_ENV = "production";
    expect(() => validateAdapterBaseUri("http://10.22.32.1", "10.22.32.1")).toThrow(/HTTPS/);
  });

  test("rejects credentials, paths, queries and fragments", () => {
    process.env.NODE_ENV = "production";
    for (const url of [
      "https://user:pass@10.22.32.1",
      "https://10.22.32.1/rest",
      "https://10.22.32.1/?token=x",
      "https://10.22.32.1/#fragment",
    ]) {
      expect(() => validateAdapterBaseUri(url, "10.22.32.1")).toThrow();
    }
  });

  test("allows HTTP only for the explicit loopback simulator", () => {
    process.env.NODE_ENV = "test";
    process.env.HFX_ALLOW_LOOPBACK_NAS_FOR_TESTS = "1";
    expect(validateAdapterBaseUri("http://127.0.0.1:8081", "127.0.0.1")).toBe("http://127.0.0.1:8081");
    expect(() => validateAdapterBaseUri("http://127.0.0.2:8081", "127.0.0.2")).toThrow(/HTTPS/);
  });
});
