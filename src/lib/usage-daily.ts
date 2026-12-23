// Per-day / per-month usage rollup (§27 follow-up) — derived from the RADIUS
// accounting rail, not fabricated. The RadiusAccounting table stores each
// event's CUMULATIVE session counters as the NAS reported them; the delta
// convention here mirrors the one processAccountingEvent uses to credit
// subscriptions (src/lib/network.ts):  delta = max(0, cumulative_now −
// cumulative_prev), baseline 0 at session start, counter resets clamped at 0 —
// so these charts can never disagree with the FUP totals by construction.
//
// RADIUS direction semantics (RFC 2866 / MikroTik): Acct-Input-Octets are
// bytes received FROM the client (upload); Acct-Output-Octets are bytes sent
// TO the client (download). Keep this mapping identical to network.ts.
//
// Timezone: Africa/Lagos is a fixed UTC+1 offset year-round (no DST), so day
// keys are computed by shifting the instant +60min and reading the UTC date
// part. Deterministic on every server regardless of the host TZ setting.
//
// The delta walk and the DB orchestration below are the SINGLE implementation
// shared with the per-month rollup (src/lib/usage-monthly.ts) — two copies of
// delta math would eventually drift and make the monthly chart disagree with
// the daily one for the same accounting events.
import { db } from "@/lib/db";

export type DailyUsageRow = { day: string; downMb: number; upMb: number };

const LAGOS_OFFSET_MIN = 60;
const MS_PER_DAY = 86_400_000;
const SKEW_MS = 5 * 60_000;

export function lagosDayKey(d: Date): string {
  return new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

export function startOfLagosDay(d: Date): Date {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - LAGOS_OFFSET_MIN * 60_000);
}

export type UsageAccountingRow = {
  sessionId: string;
  reportedAt: Date;
  inputOctetsMb: number;
  outputOctetsMb: number;
};

/** Round to 1 decimal — accounting rows carry 3, a chart needs none of that. */
export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Shared delta walk: group rows per session, sort oldest→newest, credit
 * max(0, cum − prev) per event via `credit(reportedAt, dIn, dOut)`.
 *
 * `credit` is invoked for EVERY event, including ones outside the caller's
 * window — a carry-over session must still advance its baseline before the
 * window opens, or its whole cumulative would dump onto the first charted
 * day/month. Window filtering is the caller's job (it knows its key space).
 * Future-dated rows are DROPPED beyond a small clock-skew allowance — a NAS
 * with a fast clock must never fabricate future buckets. Zero-usage rows
 * produce zero deltas, never NaN.
 */
export function walkSessionDeltas(
  rows: UsageAccountingRow[],
  opts: { now: Date },
  credit: (reportedAt: Date, uploadDelta: number, downloadDelta: number) => void,
): void {
  const now = opts.now;
  const bySession = new Map<string, { reportedAt: Date; in: number; out: number }[]>();
  for (const r of rows) {
    if (r.reportedAt.getTime() > now.getTime() + SKEW_MS) continue;
    let list = bySession.get(r.sessionId);
    if (!list) bySession.set(r.sessionId, (list = []));
    list.push({ reportedAt: r.reportedAt, in: Math.max(0, r.inputOctetsMb), out: Math.max(0, r.outputOctetsMb) });
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.reportedAt.getTime() - b.reportedAt.getTime());
    let prevIn = 0;
    let prevOut = 0;
    for (const ev of list) {
      const uploadDelta = Math.max(0, ev.in - prevIn);
      const downloadDelta = Math.max(0, ev.out - prevOut);
      prevIn = ev.in;
      prevOut = ev.out;
      credit(ev.reportedAt, uploadDelta, downloadDelta);
    }
  }
}

/** Pure day bucketing on top of the shared walk. */
export function dailyUsageBuckets(
  rows: UsageAccountingRow[],
  opts: { days: number; now?: Date },
): { days: DailyUsageRow[] } {
  const now = opts.now ?? new Date();
  const dayCount = Math.max(1, Math.min(60, Math.floor(opts.days)));
  const windowStartKey = lagosDayKey(startOfLagosDay(new Date(now.getTime() - (dayCount - 1) * MS_PER_DAY)));

  const buckets = new Map<string, { downMb: number; upMb: number }>();
  walkSessionDeltas(rows, { now }, (at, uploadDelta, downloadDelta) => {
    const key = lagosDayKey(at);
    if (key < windowStartKey) return;
    const b = buckets.get(key) ?? { downMb: 0, upMb: 0 };
    b.downMb += downloadDelta;
    b.upMb += uploadDelta;
    buckets.set(key, b);
  });

  const windowStart = startOfLagosDay(new Date(now.getTime() - (dayCount - 1) * MS_PER_DAY));
  const days: DailyUsageRow[] = [];
  for (let i = 0; i < dayCount; i++) {
    const key = lagosDayKey(new Date(windowStart.getTime() + i * MS_PER_DAY));
    const b = buckets.get(key);
    days.push({ day: key, downMb: round1(b?.downMb ?? 0), upMb: round1(b?.upMb ?? 0) });
  }
  return { days };
}

// Hard caps — the rollup runs on an authenticated customer GET, so its query
// cost must be bounded regardless of caller behaviour:
//   • 200 most recent sessions for the service (walk-in services redeeming
//     many vouchers are the high-cardinality case);
//   • 20000 accounting rows, fetched OLDEST-FIRST so every session's baseline
//     is real (a DESC fetch would invent baselines and fabricate spikes —
//     honest degradation prefers showing less over showing wrong).
// TRUNCATION DIRECTION (adversarial review finding): an asc+take fetch that
// hits the row cap drops the NEWEST events, so the most recent days can be
// under-counted — never the opposite. Surfaces must disclose "recent activity
// may be under-counted", not "oldest rows truncated" as an earlier note
// wrongly claimed. Hitting either cap sets `truncated`.
const MAX_SESSIONS = 200;
const MAX_ROWS = 20_000;

export type RollupCaps = { sessions: number; rows: number };

/**
 * Shared DB orchestration for the rollups: bounded fetch of the service's
 * accounting events overlapping the window, with cap-detection counts that
 * only run when the cap was actually hit. Returns raw events (not bucketed)
 * plus the honest `truncated` flag.
 */
export async function fetchServiceAccountingEvents(
  serviceId: string,
  opts: { windowStart: Date; caps: RollupCaps },
): Promise<{ events: UsageAccountingRow[]; truncated: boolean }> {
  const sessionFilter = {
    serviceId,
    OR: [{ startedAt: { gte: opts.windowStart } }, { lastUpdateAt: { gte: opts.windowStart } }, { stoppedAt: { gte: opts.windowStart } }],
  };

  const sessions = await db.radiusSession.findMany({
    where: sessionFilter,
    select: { id: true },
    orderBy: { startedAt: "desc" },
    take: opts.caps.sessions,
  });
  const ids = sessions.map((s) => s.id);
  // Cap detection costs one indexed COUNT only when the cap was actually hit.
  const truncatedSessions = ids.length === opts.caps.sessions
    && (await db.radiusSession.count({ where: sessionFilter })) > opts.caps.sessions;

  // Only events that actually advanced the subscriber accounting transaction
  // belong in the customer usage projection. OUT_OF_ORDER and other rejected
  // snapshots are retained for audit, but must not inflate charts.
  const accountingFilter = { sessionId: { in: ids }, processed: true };
  const rows = ids.length
    ? await db.radiusAccounting.findMany({
        where: accountingFilter,
        select: { sessionId: true, reportedAt: true, inputOctetsMb: true, outputOctetsMb: true },
        orderBy: [{ reportedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: opts.caps.rows,
      })
    : [];
  const truncatedRows = rows.length === opts.caps.rows
    && (await db.radiusAccounting.count({ where: accountingFilter })) > opts.caps.rows;

  return { events: rows, truncated: truncatedSessions || truncatedRows };
}

export async function buildServiceDailyUsage(
  serviceId: string,
  opts?: { days?: number },
): Promise<{ days: DailyUsageRow[]; truncated: boolean }> {
  const dayCount = opts?.days ?? 14;
  const now = new Date();
  const windowStart = startOfLagosDay(new Date(now.getTime() - (dayCount - 1) * MS_PER_DAY));
  const { events, truncated } = await fetchServiceAccountingEvents(serviceId, {
    windowStart,
    caps: { sessions: MAX_SESSIONS, rows: MAX_ROWS },
  });
  const { days } = dailyUsageBuckets(events, { days: dayCount, now });
  return { days, truncated };
}
