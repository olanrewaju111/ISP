// Unit tests — BR-043 PPPoE one-device rule (RouterOS only-one style): the
// pure wire-decision helpers pinned the same way the BR-016 voucher binding
// helpers are. The DB orchestration (bind-on-first-use, only-one session
// guard, stale reap) is verified live against the lab RADIUS rail in
// scripts/dev/verify-pppoe-one-device.ts (Runbook §26).
import { test, expect, describe } from "bun:test";
import {
  parseRadiusAuthMethod, pppoeDeviceVerdict, pppoeFreshnessWindowSec, splitFreshSessions, voucherRadiusDeviceMatches,
} from "../../../src/lib/aaa/radius";

describe("pppoeDeviceVerdict — BR-043 device decision", () => {
  test("no MAC-shaped Calling-Station-Id is UNBINDABLE — tolerated, never binds", () => {
    expect(pppoeDeviceVerdict(null, undefined)).toBe("UNBINDABLE");
    expect(pppoeDeviceVerdict(null, "")).toBe("UNBINDABLE");
    expect(pppoeDeviceVerdict(null, "junk")).toBe("UNBINDABLE");
    expect(pppoeDeviceVerdict(null, "10.0.0.1")).toBe("UNBINDABLE"); // an IP is not a device MAC
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:FF", null)).toBe("UNBINDABLE"); // bound box, attribute omitted
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:FF", "aabbccddeee")).toBe("UNBINDABLE"); // 11 nibbles
  });

  test("unbound credentials + a MAC-shaped CSID in any dialect → BIND", () => {
    expect(pppoeDeviceVerdict(null, "AA-BB-CC-DD-EE-0A")).toBe("BIND");
    expect(pppoeDeviceVerdict(undefined, "aa:bb:cc:dd:ee:0a")).toBe("BIND");
    expect(pppoeDeviceVerdict("", "aabb.ccdd.ee0a")).toBe("BIND");
    expect(pppoeDeviceVerdict("  ", "AA-BB-CC-DD-EE-0A")).toBe("BIND"); // whitespace-only counts as unbound
  });

  test("same device in a different NAS dialect → MATCH (canonical comparison)", () => {
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:0A", "aa-bb-cc-dd-ee-0a")).toBe("MATCH");
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:0A", "aabbccddee0a")).toBe("MATCH");
    expect(pppoeDeviceVerdict("aabbccddee0a", "AA:BB:CC:DD:EE:0A")).toBe("MATCH"); // raw stored form still resolves
  });

  test("a different device → MISMATCH — the stolen credentials do not come up", () => {
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:0A", "AA-BB-CC-DD-EE-0B")).toBe("MISMATCH");
    expect(pppoeDeviceVerdict("AA:BB:CC:DD:EE:0A", "11:22:33:44:55:66")).toBe("MISMATCH");
  });
});

describe("pppoeFreshnessWindowSec — only-one liveness window", () => {
  test("BR-021 default pacing (300 s) floors the window at 10 minutes", () => {
    expect(pppoeFreshnessWindowSec(null)).toBe(600);
    expect(pppoeFreshnessWindowSec(0)).toBe(600); // misconfigured NAS → default 300
    expect(pppoeFreshnessWindowSec(-5)).toBe(600);
    expect(pppoeFreshnessWindowSec(300)).toBe(600);
  });
  test("fast lab interims still floor at 10 minutes (jitter margin)", () => {
    expect(pppoeFreshnessWindowSec(3)).toBe(600);
    expect(pppoeFreshnessWindowSec(60)).toBe(600);
  });
  test("slow-pacing NAS windows stretch with its own interim", () => {
    expect(pppoeFreshnessWindowSec(700)).toBe(1400);
    expect(pppoeFreshnessWindowSec(3600)).toBe(7200);
  });
});

describe("splitFreshSessions — alive vs silent-drop zombie rows", () => {
  const now = new Date("2026-11-23T12:00:00Z");
  const row = (id: string, startedAt: string, lastUpdateAt: string | null) => ({
    id, startedAt: new Date(startedAt), lastUpdateAt: lastUpdateAt ? new Date(lastUpdateAt) : null,
  });

  test("a row that reported within the window is fresh", () => {
    const { fresh, stale } = splitFreshSessions([row("s1", "2026-11-23T11:00:00Z", "2026-11-23T11:59:00Z")], now, 600);
    expect(fresh.map((r) => r.id)).toEqual(["s1"]);
    expect(stale).toHaveLength(0);
  });

  test("a row silent past the window is stale (reapable zombie)", () => {
    const { fresh, stale } = splitFreshSessions([row("s1", "2026-11-23T11:00:00Z", "2026-11-23T11:49:00Z")], now, 600);
    expect(fresh).toHaveLength(0);
    expect(stale.map((r) => r.id)).toEqual(["s1"]);
  });

  test("no interim yet — startedAt is the freshness baseline", () => {
    const { fresh, stale } = splitFreshSessions(
      [row("young", "2026-11-23T11:57:00Z", null), row("old", "2026-11-23T10:00:00Z", null)],
      now, 600,
    );
    expect(fresh.map((r) => r.id)).toEqual(["young"]);
    expect(stale.map((r) => r.id)).toEqual(["old"]);
  });

  test("the window boundary itself counts as alive (<= windowSec)", () => {
    const { fresh, stale } = splitFreshSessions([row("edge", "2026-11-23T11:50:00Z", null)], now, 600);
    expect(fresh.map((r) => r.id)).toEqual(["edge"]);
    expect(stale).toHaveLength(0);
  });

  test("mixed estate splits without reordering", () => {
    const { fresh, stale } = splitFreshSessions(
      [
        row("zombie", "2026-11-23T09:00:00Z", "2026-11-23T09:01:00Z"),
        row("alive", "2026-11-23T11:58:00Z", "2026-11-23T11:59:30Z"),
        row("no-report", "2026-11-23T10:30:00Z", null),
      ],
      now, 600,
    );
    expect(fresh.map((r) => r.id)).toEqual(["alive"]);
    expect(stale.map((r) => r.id)).toEqual(["zombie", "no-report"]);
  });
});


describe("voucherRadiusDeviceMatches — BR-016 fail-closed wire proof", () => {
  test("accepts only the same real MAC across supported NAS formatting dialects", () => {
    expect(voucherRadiusDeviceMatches("AA:BB:CC:DD:EE:F0", "aa-bb-cc-dd-ee-f0")).toBe(true);
    expect(voucherRadiusDeviceMatches("aabb.ccdd.eef0", "AABBCCDDEEF0")).toBe(true);
  });
  test("rejects missing, malformed, IP-only, portal and different-device identities", () => {
    for (const [bound, presented] of [
      ["AA:BB:CC:DD:EE:F0", null],
      ["AA:BB:CC:DD:EE:F0", ""],
      ["AA:BB:CC:DD:EE:F0", "IP-10.10.20.5"],
      ["PORTAL-ABC123", "PORTAL-ABC123"],
      ["IP-10.10.20.5", "IP-10.10.20.5"],
      ["AA:BB:CC:DD:EE:F0", "AA:BB:CC:DD:EE:F1"],
    ] as const) {
      expect(voucherRadiusDeviceMatches(bound, presented)).toBe(false);
    }
  });
});


describe("parseRadiusAuthMethod — fail-closed FreeRADIUS contract", () => {
  test("accepts only explicit PAP and CHAP values", () => {
    expect(parseRadiusAuthMethod("PAP")).toBe("PAP");
    expect(parseRadiusAuthMethod("CHAP")).toBe("CHAP");
  });

  test("rejects missing, malformed, differently-cased and non-string values without downgrade", () => {
    for (const value of [undefined, null, "", "pap", "chap", "CHAP ", "MS-CHAP", 1, {}, []]) {
      expect(parseRadiusAuthMethod(value)).toBeNull();
    }
  });
});
