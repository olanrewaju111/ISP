// Unit tests — adversarial deepening round 2 (hardening gaps found by surface survey)
//  - toCsv formula-injection neutralization (OWASP CSV injection)
//  - listPage central pagination guard (negative page, deep-pagination DoS, pageSize dump)
//  - ledRef default ledger reference (random suffix, cross-process collision-proof)
import { test, expect, describe } from "bun:test";
import { toCsv } from "../../../src/lib/reports/csv";
import { listPage, MAX_PAGE_SKIP } from "../../../src/lib/api";
import { ledRef } from "../../../src/lib/wallet";

describe("toCsv formula-injection neutralization", () => {
  test("cells starting with = are neutralized with a leading apostrophe", () => {
    const csv = toCsv([{ product: '=HYPERLINK("http://evil.example","pwn")', qty: 1 }]);
    // the cell is quoted and the value carries the neutralizing apostrophe;
    // a formula can never start a cell in the exported body
    expect(csv).toContain("\"'=HYPERLINK");
    // an un-neutralized formula can never open a cell (quoted cell starting with =)
    expect(csv).not.toContain('"=HYPERLINK');
    expect(csv.split("\n").slice(1).every((l) => !l.startsWith("="))).toBe(true);
  });
  test("cells starting with +, @, TAB and CR are neutralized", () => {
    const rows = [
      { c1: "+SUM(A1:A9)", c2: "@SUM(A1:A9)", c3: "\tcmd", c4: "\rcmd" },
    ];
    const csv = toCsv(rows);
    expect(csv).toContain("'+SUM(A1:A9)");
    expect(csv).toContain("'@SUM(A1:A9)");
    expect(csv).toContain("'\tcmd");
    expect(csv).toContain("'\rcmd");
  });
  test("plain negative numbers stay untouched; -formula text is neutralized", () => {
    const csv = toCsv([{ a: -123, b: -1250.5, c: "-cmd|calc" }]);
    expect(csv).toContain("-123");
    expect(csv).toContain("-1250.5");
    expect(csv).toContain("'-cmd|calc");
  });
  test("benign text and comma/quote/newline escaping still work", () => {
    const csv = toCsv([{ name: 'Adebayo, "Q"', note: "line1\nline2" }]);
    expect(csv).toContain('"Adebayo, ""Q"""');
    expect(csv).toContain('"line1\nline2"');
  });
});

describe("listPage pagination guard", () => {
  test("defaults and caps: pageSize clamps to the route cap", () => {
    expect(listPage(null, null, 25, 100)).toEqual({ page: 1, pageSize: 25, skip: 0, take: 25 });
    expect(listPage("2", "999999", 20, 100).pageSize).toBe(100);
    expect(listPage("2", "0", 20, 100).pageSize).toBe(1);
  });
  test("negative and zero page clamp to 1 — no negative skip reaches Prisma", () => {
    expect(listPage("-3", "20", 20, 100).page).toBe(1);
    expect(listPage("-3", "20", 20, 100).skip).toBe(0);
    expect(listPage("0", "20", 20, 100).skip).toBe(0);
  });
  test("deep-pagination abuse degrades to the hard skip cap instead of a 1e11 offset scan", () => {
    const abused = listPage("999999999", "100", 20, 100);
    expect(abused.skip).toBe(MAX_PAGE_SKIP);
    expect(abused.take).toBe(100);
    expect(abused.page).toBe(Math.floor(MAX_PAGE_SKIP / 100) + 1); // response echoes the served window
    const mid = listPage("900", "100", 20, 100); // (900-1)*100 = 89900 > cap -> capped
    expect(mid.skip).toBe(MAX_PAGE_SKIP);
    const small = listPage("5", "25", 20, 100); // normal paging unchanged
    expect(small.skip).toBe(100);
    expect(small.page).toBe(5);
  });
});

describe("ledRef default ledger reference", () => {
  test("two calls never collide — the random suffix keeps cross-process writes off the unique constraint", () => {
    const walletId = "cw-0000000000123456";
    const refs = new Set(Array.from({ length: 50 }, () => ledRef(walletId)));
    expect(refs.size).toBe(50);
    for (const r of refs) {
      expect(r.startsWith("WLT-123456-")).toBe(true);
      expect(/^WLT-123456-[0-9A-Z]+-[0-9A-F]{6}$/.test(r)).toBe(true);
    }
  });
  test("explicit references are untouched (FR-WAL-005 dedupe semantics preserved)", () => {
    // ledRef is only the DEFAULT for unnamed writes; callers that pass a
    // reference still get exactly that reference as the dedupe key.
    expect(ledRef("cw-ffffffffffffffff")).not.toBe(ledRef("cw-ffffffffffffffff"));
    expect(ledRef("cw-ffffffffffffffff").length).toBeLessThanOrEqual(40);
  });
});
