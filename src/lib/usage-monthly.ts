// Per-month usage rollup (?months param on GET /api/mobile/services/[id], §27
// follow-up) — same accounting rail, same delta convention as usage-daily.ts,
// deliberately built on the SHARED walk + fetch helpers so the monthly chart
// can never drift from the daily one or from the FUP credit path.
//
// Month keys are Lagos months: the fixed UTC+1 shift moves the month boundary
// too (23:30Z on the last UTC day of a month is already 00:30 Lagos on the
// 1st of the NEXT month, and must land in the new month). Deterministic
// regardless of the host TZ setting.
import {
  fetchServiceAccountingEvents,
  round1,
  walkSessionDeltas,
  type UsageAccountingRow,
} from "@/lib/usage-daily";

export type MonthlyUsageRow = { month: string; downMb: number; upMb: number };

const LAGOS_OFFSET_MIN = 60;
const MAX_MONTHS = 24;

export function lagosMonthKey(d: Date): string {
  return new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000).toISOString().slice(0, 7);
}

/** First UTC instant that belongs to the Lagos month containing `d`. */
export function startOfLagosMonth(d: Date): Date {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000);
  shifted.setUTCDate(1);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - LAGOS_OFFSET_MIN * 60_000);
}

/**
 * Month keys for the window, oldest→newest, current (partial) month last.
 * Built in shifted coordinates with UTC month arithmetic — Date.UTC
 * normalizes overflow (month index −1 → previous year's December), so the
 * Dec→Jan year boundary needs no special case.
 */
export function lagosMonthKeys(now: Date, months: number): string[] {
  const shifted = new Date(now.getTime() + LAGOS_OFFSET_MIN * 60_000);
  const keys: string[] = [];
  for (let i = months - 1; i >= 0; i--) {
    keys.push(new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  }
  return keys;
}

/** Pure month bucketing on top of the shared walk. */
export function monthlyUsageBuckets(
  rows: UsageAccountingRow[],
  opts: { months: number; now?: Date },
): { months: MonthlyUsageRow[] } {
  const now = opts.now ?? new Date();
  const monthCount = Math.max(1, Math.min(MAX_MONTHS, Math.floor(opts.months)));
  const keys = lagosMonthKeys(now, monthCount);
  const oldest = keys[0];

  const buckets = new Map<string, { downMb: number; upMb: number }>();
  walkSessionDeltas(rows, { now }, (at, uploadDelta, downloadDelta) => {
    const key = lagosMonthKey(at);
    if (key < oldest) return; // fixed-width YYYY-MM keys compare safely as strings
    const b = buckets.get(key) ?? { downMb: 0, upMb: 0 };
    b.downMb += downloadDelta;
    b.upMb += uploadDelta;
    buckets.set(key, b);
  });

  return {
    months: keys.map((m) => {
      const b = buckets.get(m);
      return { month: m, downMb: round1(b?.downMb ?? 0), upMb: round1(b?.upMb ?? 0) };
    }),
  };
}

// Caps — a 24-month window of walk-in voucher traffic is far more
// session-heavy than a 14-day one, so the session cap is looser here; the row
// cap matches the daily rollup's bound (one indexed, narrow projection).
// Hitting either cap sets `truncated`, and the truncation direction is the
// same as documented in usage-daily.ts: sessions are kept newest-first (old
// months may lose whole sessions) while accounting rows are fetched
// oldest-first (recent days may be under-counted).
const MAX_SESSIONS = 1000;
const MAX_ROWS = 20_000;

export async function buildServiceMonthlyUsage(
  serviceId: string,
  opts?: { months?: number },
): Promise<{ months: MonthlyUsageRow[]; truncated: boolean }> {
  const monthCount = Math.max(1, Math.min(MAX_MONTHS, Math.floor(opts?.months ?? 6)));
  const now = new Date();
  const keys = lagosMonthKeys(now, monthCount);
  const windowStart = startOfLagosMonth(new Date(`${keys[0]}-01T00:00:00Z`));
  const { events, truncated } = await fetchServiceAccountingEvents(serviceId, {
    windowStart,
    caps: { sessions: MAX_SESSIONS, rows: MAX_ROWS },
  });
  const { months } = monthlyUsageBuckets(events, { months: monthCount, now });
  return { months, truncated };
}

/**
 * ?months param parsing — the param GATES the monthly projection (absent →
 * the default GET pays zero extra query cost, and older consumers see an
 * unchanged response shape). Present-but-bogus is rejected, not silently
 * clamped: a caller that asked for 6 months and quietly received 24 would
 * chart the wrong window without ever learning its param was dropped.
 * Strict ^\d{1,3}$ also refuses floats ("6.5"), signs ("-1"), exponent
 * notation ("1e2"), whitespace (" 6") and non-ASCII digits — Number() is
 * never given a chance to coerce anything surprising.
 */
export type MonthsParam = { ok: true; months: number } | { ok: false; reason: string };

export function parseMonthsParam(raw: string | null): MonthsParam {
  if (raw === null) return { ok: true, months: 0 }; // absent → gate closed
  if (!/^\d{1,3}$/.test(raw)) return { ok: false, reason: "months must be a positive integer" };
  const n = Number(raw);
  if (n < 1 || n > MAX_MONTHS) return { ok: false, reason: `months must be between 1 and ${MAX_MONTHS}` };
  return { ok: true, months: n };
}
