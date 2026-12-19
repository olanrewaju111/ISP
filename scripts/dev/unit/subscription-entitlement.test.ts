import { describe, expect, test } from "bun:test";
import { selectActiveEntitlement, type EntitlementSubscription } from "../../../src/lib/subscription-entitlement";

const now = new Date("2026-12-19T12:00:00.000Z");
function sub(overrides: Partial<EntitlementSubscription> = {}): EntitlementSubscription {
  return {
    id: "sub-default",
    status: "ACTIVE",
    activationTime: new Date("2026-12-01T00:00:00.000Z"),
    expiryTime: new Date("2026-12-20T00:00:00.000Z"),
    graceUntilAt: null,
    ...overrides,
  };
}

describe("selectActiveEntitlement — RADIUS and portal consistency", () => {
  test("keeps a non-expiring ACTIVE subscription usable", () => {
    const result = selectActiveEntitlement([sub({ expiryTime: null })], now);
    expect(result.sub?.id).toBe("sub-default");
    expect(result.grace).toBe(false);
  });

  test("prefers a usable ACTIVE subscription over a newer expired or scheduled row", () => {
    const usable = sub({ id: "usable", activationTime: new Date("2026-12-01T00:00:00Z") });
    const expired = sub({ id: "expired", status: "EXPIRED", activationTime: new Date("2026-12-18T00:00:00Z"), expiryTime: new Date("2026-12-18T00:00:00Z") });
    const scheduled = sub({ id: "scheduled", status: "SCHEDULED", activationTime: new Date("2026-12-21T00:00:00Z") });
    expect(selectActiveEntitlement([expired, scheduled, usable], now).sub?.id).toBe("usable");
  });

  test("does not activate a future-dated ACTIVE subscription early", () => {
    const future = sub({ id: "future", activationTime: new Date("2026-12-20T00:00:00.000Z") });
    const current = sub({ id: "current", activationTime: new Date("2026-12-01T00:00:00.000Z") });
    expect(selectActiveEntitlement([future, current], now).sub?.id).toBe("current");
    expect(selectActiveEntitlement([future], now)).toEqual({ sub: null, grace: false });
  });

  test("chooses the most recently activated entitlement when multiple ACTIVE plans overlap", () => {
    const older = sub({ id: "older" });
    const newer = sub({ id: "newer", activationTime: new Date("2026-12-10T00:00:00Z") });
    expect(selectActiveEntitlement([newer, older], now).sub?.id).toBe("newer");
  });

  test("falls back to an unexpired renewal grace entitlement only when no active plan exists", () => {
    const graced = sub({ id: "graced", status: "EXPIRED", expiryTime: new Date("2026-12-18T00:00:00Z"), graceUntilAt: new Date("2026-12-20T00:00:00Z") });
    const result = selectActiveEntitlement([graced], now);
    expect(result.sub?.id).toBe("graced");
    expect(result.grace).toBe(true);
  });

  test("rejects grace at its exact boundary and expired ACTIVE plans", () => {
    const boundary = sub({ id: "boundary", status: "EXPIRED", graceUntilAt: now });
    const expiredActive = sub({ id: "expired-active", expiryTime: new Date(now.getTime() - 1) });
    expect(selectActiveEntitlement([boundary, expiredActive], now)).toEqual({ sub: null, grace: false });
  });

  test("returns no entitlement for suspended, cancelled, pending or historical rows", () => {
    const rows = ["SUSPENDED", "CANCELLED", "PENDING_PAYMENT", "SCHEDULED", "EXPIRED"].map((status) =>
      sub({ id: status, status, expiryTime: new Date(now.getTime() - 1), graceUntilAt: null }),
    );
    expect(selectActiveEntitlement(rows, now)).toEqual({ sub: null, grace: false });
  });

  test("selection is deterministic for equal activation timestamps", () => {
    const a = sub({ id: "a" });
    const b = sub({ id: "b" });
    expect(selectActiveEntitlement([b, a], now).sub?.id).toBe("a");
    expect(selectActiveEntitlement([a, b], now).sub?.id).toBe("a");
  });
});
