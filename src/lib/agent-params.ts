// Agent-area parameter guards (adversarial sweep — agent round).
// Pure functions only: the unit suite pins them without a database, and both
// the payouts route and the agent-report route share them so validation can
// never drift between the two.
import { lagosDayKey, startOfLagosDay } from "@/lib/usage-daily";
import { lagosMonthKey } from "@/lib/usage-monthly";

export const PAYOUT_MAX_KOBO = 5_000_000_000; // ₦50,000,000 single-entry cap — parity with AGENT_FUNDING

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * YYYY-MM period key for AgentPayout.periodKey — free text ("dec backlog",
 * 400-char strings, "2026-13") used to flow straight into the ledger.
 */
export function parsePeriodKey(raw: unknown): Parsed<string | null> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}$/.test(s)) return { ok: false, reason: "periodKey must look like 2026-11 (YYYY-MM)" };
  const month = Number(s.slice(5, 7));
  if (month < 1 || month > 12) return { ok: false, reason: "periodKey month must be 01..12" };
  return { ok: true, value: s };
}

/**
 * Payout amount guard: positive, at most 2 decimal places (integer kobo),
 * single-entry cap. The old Number()*100 path accepted "1e999" (Infinity),
 * 3-decimal rounding drift and unbounded money-out entries.
 */
export function payoutKoboFromNaira(raw: unknown): Parsed<number> {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, reason: "Amount must be a positive number" };
  const kobo = n * 100;
  if (Math.abs(Math.round(kobo) - kobo) > 1e-6) return { ok: false, reason: "Amount supports at most 2 decimal places (kobo)" };
  const rounded = Math.round(kobo);
  if (rounded > PAYOUT_MAX_KOBO) return { ok: false, reason: "Amount exceeds the single-entry cap (₦50,000,000)" };
  return { ok: true, value: rounded };
}

/**
 * Reference serial extractor — PAY-AG-000042 → 42. Malformed or zero-padded
 * drift degrades to 0 instead of NaN (parseInt("garbage") produced
 * "PAY-AG-NaN" references that then poisoned the sequence forever).
 */
export function payoutRefSeq(reference: string): number {
  const m = /^PAY-AG-(\d+)$/.exec(reference);
  return m ? parseInt(m[1], 10) : 0;
}

export function payoutRefFromSeq(seq: number): string {
  return `PAY-AG-${String(Math.max(0, Math.floor(seq))).padStart(6, "0")}`;
}

/**
 * Commission accrual in KOBO = margin kobo × the agent's stored rate, rounded
 * to the nearest kobo. ONE definition shared by the payouts ceiling (§34),
 * the league table's commissionAccrualNaira (the same quantity rendered as
 * 2dp naira) and the KPI-parity probe — the ceiling must never disagree with
 * the report an operator settles against.
 */
export function commissionAccrualKobo(marginKobo: number, rate: number): number {
  return Math.round(marginKobo * rate);
}

const GROUP_BYS = ["day", "week", "month"] as const;
export type AgentGroupBy = (typeof GROUP_BYS)[number];

export const AGENT_REPORT_MAX_RANGE_DAYS = 366;

const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * One bound of the report window. A date-only "YYYY-MM-DD" used to parse as
 * midnight UTC — with `lte: to` the ENTIRE end day silently dropped out of
 * every query (a report "through Nov 25" actually stopped at Nov 25 00:00Z).
 * Date-only bounds now anchor to the Lagos (UTC+1) business day: `from` at
 * Lagos midnight, `to` inclusive through 23:59:59.999 Lagos. Full ISO
 * timestamps (with a time component) keep their exact semantics.
 */
function parseReportBound(raw: string, endOfDay: boolean): Date | null {
  const trimmed = raw.trim();
  if (DAY_ONLY.test(trimmed)) {
    const start = startOfLagosDay(new Date(trimmed));
    if (Number.isNaN(start.getTime())) return null;
    return endOfDay ? new Date(start.getTime() + 864e5 - 1) : start;
  }
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Agent-report range guard. `new Date("banana")` used to yield an Invalid
 * Date that 500'd inside Prisma; inverted ranges and multi-year windows
 * reached the database raw. Absent values keep the 30-day default window.
 */
export function parseAgentReportRange(
  fromRaw: string | null,
  toRaw: string | null,
  groupByRaw: string | null,
  now = new Date(),
): Parsed<{ from: Date; to: Date; groupBy: AgentGroupBy }> {
  let from: Date;
  if (fromRaw === null || fromRaw === "") {
    from = new Date(now.getTime() - 30 * 864e5);
  } else {
    const d = parseReportBound(fromRaw, false);
    if (!d) return { ok: false, reason: "from is not a valid date (ISO 8601 expected)" };
    from = d;
  }
  let to: Date;
  if (toRaw === null || toRaw === "") {
    to = now;
  } else {
    const d = parseReportBound(toRaw, true);
    if (!d) return { ok: false, reason: "to is not a valid date (ISO 8601 expected)" };
    to = d;
  }
  if (to.getTime() < from.getTime()) return { ok: false, reason: "to must not be earlier than from" };
  if (to.getTime() - from.getTime() > AGENT_REPORT_MAX_RANGE_DAYS * 864e5) {
    return { ok: false, reason: `Range exceeds ${AGENT_REPORT_MAX_RANGE_DAYS} days — narrow the window` };
  }
  // Empty string behaves like absent (same convention as from/to above).
  const groupBy = (groupByRaw || "day") as AgentGroupBy;
  if (!GROUP_BYS.includes(groupBy)) return { ok: false, reason: "groupBy must be one of day, week, month" };
  return { ok: true, value: { from, to, groupBy } };
}

/**
 * Report period buckets follow the Lagos business day (the platform's fixed
 * UTC+1 clock), matching parseAgentReportRange's day anchoring — the old UTC
 * buckets put a 00:30 Lagos sale on the previous day's row.
 */
export function lagosPeriodKeyOf(d: Date, groupBy: AgentGroupBy): string {
  if (groupBy === "day") return lagosDayKey(d);
  if (groupBy === "month") return lagosMonthKey(d);
  const [y, m, dd] = lagosDayKey(d).split("-").map(Number);
  const dayUtc = Date.UTC(y, m - 1, dd);
  const dow = new Date(dayUtc).getUTCDay(); // 0=Sun..6=Sat
  const monday = new Date(dayUtc - ((dow + 6) % 7) * 864e5);
  return `W-${monday.toISOString().slice(0, 10)}`;
}

/**
 * Stock display rows: risk-first ordering (soonest expiry first, no-expiry
 * stock last, oldest stock first within equal expiry) so the bounded window
 * always shows the codes an agent should act on. Rows keep exact totals —
 * the cap only bounds the DISPLAY window, never the totals.
 */
export const STOCK_ROW_CAP = 200;
type StockRowInput = { expiresAt?: string | null; createdAt?: string | null };
export function orderStockRiskFirst<T extends StockRowInput>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const ax = a.expiresAt ? Date.parse(a.expiresAt) : Number.POSITIVE_INFINITY;
    const bx = b.expiresAt ? Date.parse(b.expiresAt) : Number.POSITIVE_INFINITY;
    if (ax !== bx) return ax - bx;
    const ac = a.createdAt ? Date.parse(a.createdAt) : Number.POSITIVE_INFINITY;
    const bc = b.createdAt ? Date.parse(b.createdAt) : Number.POSITIVE_INFINITY;
    return ac - bc;
  });
}
