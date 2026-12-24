import { describe, expect, test } from "bun:test";
import { getApplicationRootRoute } from "../../../src/lib/host-routing";

describe("first-party application root routing", () => {
  test("keeps the admin root unchanged and maps other application roots", () => {
    expect(getApplicationRootRoute("admin.int.heedfx.com", "/")).toBeNull();

    const cases: Array<[string, string]> = [
      ["portal.int.heedfx.com", "/portal"],
      ["agent.int.heedfx.com", "/agent"],
      ["hotspot.int.heedfx.com", "/hotspot"],
      ["gateway.int.heedfx.com", "/hotspot"],
    ];

    for (const [hostname, expected] of cases) {
      expect(getApplicationRootRoute(hostname, "/")).toBe(expected);
    }
  });

  test("normalizes host casing, numeric ports, and a trailing DNS dot", () => {
    expect(getApplicationRootRoute("PORTAL.INT.HEEDFX.COM.:3000", "/")).toBe("/portal");
    expect(getApplicationRootRoute("AGENT.INT.HEEDFX.COM:443", "/")).toBe("/agent");
  });

  test("does not rewrite non-root application paths", () => {
    for (const hostname of [
      "admin.int.heedfx.com",
      "portal.int.heedfx.com",
      "agent.int.heedfx.com",
      "hotspot.int.heedfx.com",
      "gateway.int.heedfx.com",
    ]) {
      expect(getApplicationRootRoute(hostname, "/api/auth/me")).toBeNull();
      expect(getApplicationRootRoute(hostname, "/_next/static/chunk.js")).toBeNull();
      expect(getApplicationRootRoute(hostname, "/hotspot/recover")).toBeNull();
      expect(getApplicationRootRoute(hostname, "/portal/")).toBeNull();
    }
  });

  test("does not route unknown, lookalike, or attacker-controlled hostnames", () => {
    for (const hostname of [
      "int.heedfx.com",
      "portal.int.heedfx.com.attacker.test",
      "attacker-portal.int.heedfx.com",
      "portal.example.com",
      "portal.int.heedfx.com:443.attacker.test",
      "",
    ]) {
      expect(getApplicationRootRoute(hostname, "/")).toBeNull();
    }
  });

  test("does not rewrite paths that merely resemble the root", () => {
    expect(getApplicationRootRoute("portal.int.heedfx.com", "//")).toBeNull();
    expect(getApplicationRootRoute("portal.int.heedfx.com", "/.")).toBeNull();
  });
});
