export type PromoGrantBalance = {
  id: string;
  grantedMb: number;
  usedMb: number;
};

export type PromoGrantDraw = { id: string; amountMb: number };

/**
 * Allocate a traffic delta across active promotional grants in caller-supplied
 * FIFO order. The aggregate subscription balance caps the grant sum, so stale
 * aggregate or entitlement rows can never create extra bonus data.
 */
export function allocatePromoUsage(
  trafficDeltaMb: number,
  aggregateAvailableMb: number,
  grants: readonly PromoGrantBalance[],
): { totalMb: number; draws: PromoGrantDraw[] } {
  if (!Number.isFinite(trafficDeltaMb) || trafficDeltaMb < 0 ||
      !Number.isFinite(aggregateAvailableMb) || aggregateAvailableMb < 0) {
    throw new Error("INVALID_PROMO_USAGE_INPUT");
  }
  for (const grant of grants) {
    if (!Number.isFinite(grant.grantedMb) || !Number.isFinite(grant.usedMb) ||
        grant.grantedMb < 0 || grant.usedMb < 0 || grant.usedMb > grant.grantedMb + 0.000001) {
      throw new Error("INVALID_PROMO_GRANT_BALANCE");
    }
  }
  const entitlementAvailable = grants.reduce(
    (sum, grant) => sum + Math.max(0, grant.grantedMb - grant.usedMb), 0,
  );
  let remaining = Math.min(trafficDeltaMb, aggregateAvailableMb, entitlementAvailable);
  const draws: PromoGrantDraw[] = [];
  for (const grant of grants) {
    if (remaining <= 0.000001) break;
    const available = Math.max(0, grant.grantedMb - grant.usedMb);
    const amountMb = Math.min(remaining, available);
    if (amountMb <= 0) continue;
    draws.push({ id: grant.id, amountMb });
    remaining = Math.max(0, remaining - amountMb);
  }
  return { totalMb: Math.min(trafficDeltaMb, aggregateAvailableMb, entitlementAvailable) - remaining, draws };
}
