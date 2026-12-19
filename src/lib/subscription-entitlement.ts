/**
 * Shared entitlement selection for RADIUS and customer-facing status.
 *
 * Select a currently usable ACTIVE subscription first (including plans with
 * no expiry), otherwise the newest still-valid renewal-grace entitlement.
 * Historical, scheduled, suspended and expired rows never mask a usable plan.
 */
export type EntitlementSubscription = {
  id: string;
  status: string;
  activationTime: Date | null;
  expiryTime: Date | null;
  graceUntilAt?: Date | null;
};

export type EntitlementSelection<T extends EntitlementSubscription> = {
  sub: T | null;
  grace: boolean;
};

function newest<T extends EntitlementSubscription>(rows: T[], dateOf: (row: T) => number): T | null {
  return rows.sort((a, b) => {
    const delta = dateOf(b) - dateOf(a);
    return delta || a.id.localeCompare(b.id);
  })[0] ?? null;
}

export function selectActiveEntitlement<T extends EntitlementSubscription>(
  subscriptions: readonly T[],
  now: Date = new Date(),
): EntitlementSelection<T> {
  const active = newest(
    subscriptions.filter((s) => s.status === "ACTIVE" &&
      (!s.activationTime || s.activationTime.getTime() <= now.getTime()) &&
      (!s.expiryTime || s.expiryTime.getTime() > now.getTime())),
    (s) => s.activationTime?.getTime() ?? 0,
  );
  if (active) return { sub: active, grace: false };

  const grace = newest(
    subscriptions.filter((s) => s.status === "EXPIRED" && !!s.graceUntilAt && s.graceUntilAt.getTime() > now.getTime()),
    (s) => s.graceUntilAt?.getTime() ?? 0,
  );
  return grace ? { sub: grace, grace: true } : { sub: null, grace: false };
}
