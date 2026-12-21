/**
 * RADIUS accounting timestamps are supplied by the NAS. Reject timestamps
 * implausibly far in the future: a clock-skewed/misconfigured NAS must not
 * make a disconnected client appear online indefinitely.
 */
export const RADIUS_MAX_FUTURE_SKEW_MS = 2 * 60_000;

export function isRadiusSessionFresh(
  lastUpdateAt: Date | null,
  startedAt: Date,
  now: Date | number = Date.now(),
  maxAgeMs = 15 * 60_000,
  maxFutureSkewMs = RADIUS_MAX_FUTURE_SKEW_MS,
): boolean {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const lastSeenMs = (lastUpdateAt ?? startedAt).getTime();
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(lastSeenMs) ||
    !Number.isFinite(maxAgeMs) ||
    !Number.isFinite(maxFutureSkewMs) ||
    maxAgeMs < 0 ||
    maxFutureSkewMs < 0
  ) return false;

  const ageMs = nowMs - lastSeenMs;
  return ageMs >= -maxFutureSkewMs && ageMs <= maxAgeMs;
}
