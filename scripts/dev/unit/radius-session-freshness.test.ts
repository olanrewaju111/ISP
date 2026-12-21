import { describe, expect, test } from "bun:test";
import { isRadiusSessionFresh, RADIUS_MAX_FUTURE_SKEW_MS } from "../../../src/lib/radius-session-freshness";

const now = new Date("2026-12-21T12:00:00.000Z");

describe("isRadiusSessionFresh", () => {
  test("accepts a recent interim update", () => {
    expect(isRadiusSessionFresh(new Date(now.getTime() - 5 * 60_000), now, now)).toBe(true);
  });

  test("falls back to Accounting-Start when no interim update exists", () => {
    expect(isRadiusSessionFresh(null, new Date(now.getTime() - 60_000), now)).toBe(true);
  });

  test("rejects sessions older than the freshness window", () => {
    expect(isRadiusSessionFresh(new Date(now.getTime() - 15 * 60_000 - 1), now, now)).toBe(false);
  });

  test("allows small NAS clock skew", () => {
    expect(isRadiusSessionFresh(new Date(now.getTime() + 30_000), now, now)).toBe(true);
  });

  test("rejects implausibly future-dated NAS accounting timestamps", () => {
    expect(isRadiusSessionFresh(new Date(now.getTime() + RADIUS_MAX_FUTURE_SKEW_MS + 1), now, now)).toBe(false);
  });

  test("rejects invalid dates and invalid windows", () => {
    expect(isRadiusSessionFresh(new Date(Number.NaN), now, now)).toBe(false);
    expect(isRadiusSessionFresh(now, now, now, -1)).toBe(false);
  });
});
