// BR-045 — concurrent session policy (RUNBOOK §36).
//
// Before this module a credential could mint UNLIMITED concurrent sessions:
// 14-day customer rows (deviceLabel + ipAddress are stored but nobody capped
// them) and 30-minute staff rows alike. A password-guessing win, a shared
// household login or a runaway kiosk could accumulate dozens of live sessions
// with no sign they existed — and the customer had no screen to see or revoke
// them (the only rails were "logout this device" and "password reset nukes
// everything").
//
// Two rules, one module so the probe/tests/UI all assert the same numbers:
//  - CAP: minting a new session revokes the OLDEST active sessions beyond the
//    cap (newest-wins). Caps are family-friendly: the household pattern
//    (TV + 3 phones + 2 tablets) needs 6 live customer sessions, so the
//    customer cap is 8; staff/agent sessions are short (30-min default) and
//    cap at 5.
//  - PIN: the session that just minted (or the one currently in use by the
//    caller) is NEVER evicted, even when legacy pre-cap data would push it
//    out of the newest window. Worst case that keeps cap+1 rows live — an
//    honest safety exception, not a hidden second cap.
//
// Pure functions here; the DB plumbing lives in auth.ts / customer-auth.ts.
export const STAFF_SESSION_CAP = 5;
export const CUSTOMER_SESSION_CAP = 8;

const CAP_FLOOR = 1;
const CAP_CEILING = 32;

/** A settings-driven cap cannot disable the policy — clamp like session_timeout_min. */
export function clampSessionCap(n: number): number {
  if (!Number.isFinite(n)) return CAP_FLOOR;
  return Math.min(CAP_CEILING, Math.max(CAP_FLOOR, Math.trunc(n)));
}

/** Expiry is exclusive: a session is invalid at the exact expiresAt instant. */
export function isSessionExpired(expiresAt: Date, now = new Date()): boolean {
  return !Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime();
}

export type SessionRowLike = {
  id: string;
  createdAt: Date;
  revokedAt: Date | null;
  expiresAt: Date;
};

export type SessionEvictionPlan = {
  /** Ids to revoke (oldest first) — empty when nothing needs evicting. */
  evictedIds: string[];
  /** How many rows survive after the eviction lands. */
  keptCount: number;
};

/**
 * Oldest-wins eviction plan over a snapshot of ONE user's sessions. The
 * snapshot may arrive pre-filtered or raw — expired and revoked rows are
 * ignored here either way, so callers can pass a straight findMany result.
 */
export function pickSessionEvictions(
  rows: SessionRowLike[],
  cap: number,
  now: Date,
  pinnedSessionId?: string,
): SessionEvictionPlan {
  const capN = clampSessionCap(cap);
  const active = rows
    .filter((r) => !r.revokedAt && r.expiresAt > now)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)); // newest first, deterministic ties
  const survivors = new Set<string>();
  for (const r of active.slice(0, capN)) survivors.add(r.id);
  // The pinned session always survives — a fresh login evicting itself (ms
  // tie with an older row) or a caller revoking their own floor under them
  // would be a self-lockout bug, not a policy.
  if (pinnedSessionId && active.some((r) => r.id === pinnedSessionId)) {
    survivors.add(pinnedSessionId);
  }
  // Oldest first so the reported order reads like a history (and an
  // interrupted eviction drops the newest possible victim, not the oldest).
  const evictedIds = active
    .filter((r) => !survivors.has(r.id))
    .map((r) => r.id)
    .reverse();
  return { evictedIds, keptCount: survivors.size };
}
