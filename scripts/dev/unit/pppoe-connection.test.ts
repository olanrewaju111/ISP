// Unit tests — §27 My connection pure helpers: the dial-in secret generator
// (customer-plane rotation) and the live-session display pick. The DB-backed
// projection and the endpoint gates (ownership, RBAC, rate limits, audits) are
// verified live in scripts/dev/verify-pppoe-connection.ts (Runbook §27).
import { test, expect, describe } from "bun:test";
import { generatePppoeSecret } from "../../../src/lib/pppoe-secret";
import { livePppoeSession } from "../../../src/lib/customer-view";

const AMBIGUOUS = /0|O|1|l|I/;

describe("generatePppoeSecret — customer-plane rotation", () => {
  test("default length 16, drawn from the unambiguous alphabet", () => {
    for (let i = 0; i < 50; i++) {
      const s = generatePppoeSecret();
      expect(s.length).toBe(16);
      expect(/^[a-zA-Z0-9]+$/.test(s)).toBe(true);
      expect(AMBIGUOUS.test(s)).toBe(false); // no 0/O/1/l/I — typed from a phone into a router page
    }
  });

  test("honours a custom length", () => {
    expect(generatePppoeSecret(24).length).toBe(24);
    expect(generatePppoeSecret(8).length).toBe(8);
  });

  test("CSPRNG-backed: successive draws differ", () => {
    const draws = new Set(Array.from({ length: 20 }, () => generatePppoeSecret()));
    expect(draws.size).toBe(20);
  });
});

describe("livePppoeSession — connection block display pick", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const row = (id: string, startedSec: number, lastSec: number | null) => ({
    id,
    startedAt: new Date(now.getTime() - startedSec * 1000),
    lastUpdateAt: lastSec === null ? null : new Date(now.getTime() - lastSec * 1000),
  });

  test("no rows → null", () => {
    expect(livePppoeSession([], now, 600)).toBeNull();
  });

  test("stale-only rows → null (offline display, zombie sessions are not alive)", () => {
    expect(livePppoeSession([row("a", 4000, 3600)], now, 600)).toBeNull();
  });

  test("picks the most recently ACTIVE fresh session", () => {
    const picked = livePppoeSession([row("old", 700, 640), row("new", 120, 60)], now, 600);
    expect(picked?.id).toBe("new");
  });

  test("a never-updated fresh session (lastUpdateAt null) competes on startedAt", () => {
    const picked = livePppoeSession([row("reported", 800, 300), row("newborn", 100, null)], now, 600);
    expect(picked?.id).toBe("newborn"); // baseline 100s ago beats lastUpdate 300s ago
  });

  test("boundary: exactly at the window edge is fresh (<= doctrine, same as BR-043)", () => {
    expect(livePppoeSession([row("edge", 600, null)], now, 600)?.id).toBe("edge");
    expect(livePppoeSession([row("past", 601, null)], now, 600)).toBeNull();
  });
});
