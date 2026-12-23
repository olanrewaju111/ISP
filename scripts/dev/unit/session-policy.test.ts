// Unit tests — BR-045 concurrent session policy (RUNBOOK §36): the cap is
// oldest-wins, the freshly minted / in-use session is pinned, and a clamped
// cap can never disable the policy. These pin the pure layer all three
// enforcement points share (customer login, staff login, revoke-others UI).
import { describe, expect, test } from "bun:test";
import {
  CUSTOMER_SESSION_CAP,
  STAFF_SESSION_CAP,
  clampSessionCap,
  pickSessionEvictions,
  type SessionRowLike,
} from "@/lib/session-policy";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const EXPIRY = new Date("2026-12-27T12:00:00.000Z"); // active

function row(id: string, minutesAgo: number): SessionRowLike {
  return { id, createdAt: new Date(NOW.getTime() - minutesAgo * 60000), revokedAt: null, expiresAt: EXPIRY };
}

describe("clampSessionCap", () => {
  test("sane caps pass through", () => {
    expect(clampSessionCap(1)).toBe(1);
    expect(clampSessionCap(STAFF_SESSION_CAP)).toBe(STAFF_SESSION_CAP);
    expect(clampSessionCap(CUSTOMER_SESSION_CAP)).toBe(CUSTOMER_SESSION_CAP);
  });
  test("zero / negative / NaN collapse to the floor — a bad settings write cannot disable the cap", () => {
    expect(clampSessionCap(0)).toBe(1);
    expect(clampSessionCap(-4)).toBe(1);
    expect(clampSessionCap(Number.NaN)).toBe(1);
  });
  test("absurd caps clamp to the ceiling", () => {
    expect(clampSessionCap(999)).toBe(32);
  });
});

describe("pickSessionEvictions — oldest-wins", () => {
  test("under the cap nothing is evicted", () => {
    const plan = pickSessionEvictions([row("a", 1), row("b", 2), row("c", 3)], 5, NOW);
    expect(plan.evictedIds).toEqual([]);
    expect(plan.keptCount).toBe(3);
  });
  test("over the cap the OLDEST sessions are evicted, newest survive", () => {
    const plan = pickSessionEvictions(
      [row("s1", 50), row("s2", 40), row("s3", 30), row("s4", 20), row("s5", 10), row("new", 1)],
      5,
      NOW,
      "new",
    );
    expect(plan.evictedIds).toEqual(["s1"]); // oldest first — 6 active, cap 5
    expect(plan.keptCount).toBe(5);
  });
  test("the pinned session is never evicted, even when it is not the newest", () => {
    // Legacy pre-cap flood: the CALLER's live session is old but in use.
    const plan = pickSessionEvictions(
      [row("s1", 90), row("current", 80), row("s2", 70), row("s3", 60), row("s4", 50), row("s5", 40), row("s6", 30)],
      5,
      NOW,
      "current",
    );
    expect(plan.evictedIds).not.toContain("current");
    // 7 active, cap 5 — without the pin, s1 AND current would go; the pin
    // displaces one eviction, so only the true oldest dies.
    expect(plan.evictedIds).toEqual(["s1"]);
    expect(plan.keptCount).toBe(6); // cap + the pinned safety exception
  });
  test("expired and revoked rows are ignored entirely", () => {
    const expired: SessionRowLike = { id: "e", createdAt: new Date(NOW.getTime() - 999 * 60000), revokedAt: null, expiresAt: new Date(NOW.getTime() - 1000) };
    const revoked: SessionRowLike = { id: "r", createdAt: new Date(NOW.getTime() - 998 * 60000), revokedAt: new Date(NOW.getTime() - 10), expiresAt: EXPIRY };
    const plan = pickSessionEvictions([expired, revoked, row("a", 1)], 1, NOW);
    expect(plan.evictedIds).toEqual([]);
    expect(plan.keptCount).toBe(1);
  });
  test("unknown pinned id does not distort the plan", () => {
    const plan = pickSessionEvictions([row("a", 1), row("b", 2)], 1, NOW, "ghost");
    expect(plan.evictedIds).toEqual(["b"]);
    expect(plan.keptCount).toBe(1);
  });
  test("empty input yields an empty plan", () => {
    expect(pickSessionEvictions([], 8, NOW)).toEqual({ evictedIds: [], keptCount: 0 });
  });
});

describe("isSessionExpired", () => {
  test("treats the exact expiry instant as expired", async () => {
    const { isSessionExpired } = await import("@/lib/session-policy");
    expect(isSessionExpired(NOW, NOW)).toBe(true);
    expect(isSessionExpired(new Date(NOW.getTime() - 1), NOW)).toBe(true);
    expect(isSessionExpired(new Date(NOW.getTime() + 1), NOW)).toBe(false);
    expect(isSessionExpired(new Date(Number.NaN), NOW)).toBe(true);
  });
});

describe("large session sets", () => {
  test("evicts every excess active session rather than leaving rows outside a fixed query window", () => {
    const legacy = Array.from({ length: 70 }, (_, i) => row(`legacy-${i}`, i + 1));
    const plan = pickSessionEvictions([...legacy, row("new", 0)], STAFF_SESSION_CAP, NOW, "new");
    expect(plan.evictedIds).toHaveLength(66);
    expect(plan.keptCount).toBe(STAFF_SESSION_CAP);
  });
});
