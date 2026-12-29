import { describe, expect, test } from "bun:test";
import {
  assertPermission,
  canSeeModule,
  hasPermission,
  modulesForRole,
  modulesForPermissions,
  permissionCodesForSeed,
  ROLE_PERMISSION_MAP,
} from "../../../src/lib/rbac";

describe("authoritative RBAC policy", () => {
  test("unknown roles fail closed for API permissions and navigation", () => {
    expect(hasPermission("UNKNOWN_ROLE", "customers.read")).toBe(false);
    expect(modulesForRole("UNKNOWN_ROLE")).toEqual([]);
    expect(canSeeModule("UNKNOWN_ROLE", "settings")).toBe(false);
    expect(() => assertPermission("UNKNOWN_ROLE", "customers.read")).toThrow();
  });

  test("permission-derived navigation exposes only modules with at least one grant", () => {
    expect(modulesForPermissions(["customers.read", "support.write"])).toEqual(["customers", "support"]);
    expect(modulesForPermissions(["agent.portal"])).toEqual(["agent-portal"]);
    expect(modulesForPermissions([])).toEqual([]);
  });

  test("sensitive role boundaries remain explicit", () => {
    expect(hasPermission("SUPER_ADMIN", "finance.refund")).toBe(true);
    expect(hasPermission("FINANCE_MANAGER", "finance.refund")).toBe(true);
    expect(hasPermission("NETWORK_ADMIN", "finance.refund")).toBe(false);
    expect(hasPermission("AUDITOR", "audit.view")).toBe(true);
    expect(hasPermission("AUDITOR", "customers.write")).toBe(false);
    expect(hasPermission("AGENT", "agent.portal")).toBe(true);
    expect(hasPermission("AGENT", "finance.read")).toBe(false);
  });

  test("advertising write access is granted to SUPER_ADMIN and MARKETING_MANAGER only", () => {
    expect(hasPermission("SUPER_ADMIN", "advertising.write")).toBe(true);
    expect(hasPermission("MARKETING_MANAGER", "advertising.write")).toBe(true);
    expect(hasPermission("ISP_ADMIN", "advertising.write")).toBe(false);
    expect(hasPermission("AUDITOR", "advertising.write")).toBe(false);
  });

  test("the persisted seed matrix is derived from the runtime policy", () => {
    const catalog = [...new Set(Object.values(ROLE_PERMISSION_MAP).flat().filter((code) => code !== "*"))];
    for (const role of Object.keys(ROLE_PERMISSION_MAP)) {
      const grants = permissionCodesForSeed(role, catalog);
      expect(grants.length).toBeGreaterThan(0);
      expect(new Set(grants).size).toBe(grants.length);
    }
    expect(permissionCodesForSeed("SUPER_ADMIN", catalog)).toEqual(catalog);
  });

  test("missing permission metadata fails instead of silently dropping a grant", () => {
    expect(() => permissionCodesForSeed("FINANCE_MANAGER", ["dashboard.view"])).toThrow(/missing codes/);
  });
});
