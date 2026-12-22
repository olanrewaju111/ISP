export type RebindRequest = {
  subscriptionReference: string;
  deviceMac: string;
  reason: string;
  evidenceReference: string;
};

export const REBIND_CLAIM_MAX_ATTEMPTS = 5;
export const REBIND_CLAIM_TTL_MS = 10 * 60_000;
export const REBIND_OBSERVATION_MAX_AGE_MS = 10 * 60_000;

export function normalizeRebindMac(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const hex = value.trim().replace(/[:.\-\s]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  return hex.toUpperCase().match(/.{2}/g)!.join(":");
}

export function parseRebindRequest(body: Record<string, unknown>): RebindRequest | null {
  const subscriptionReference = typeof body.subscriptionReference === "string"
    ? body.subscriptionReference.trim().toUpperCase()
    : "";
  const deviceMac = normalizeRebindMac(body.deviceMac);
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
  const evidenceReference = typeof body.evidenceReference === "string"
    ? body.evidenceReference.trim().toUpperCase().slice(0, 32)
    : "";
  if (!/^HFX-SUB-[A-Z0-9-]{3,32}$/.test(subscriptionReference) || !deviceMac ||
      reason.length < 12 || !/^TKT-[0-9]{4,10}$/.test(evidenceReference)) return null;
  return { subscriptionReference, deviceMac, reason, evidenceReference };
}

export function recentRebindObservationMatches(
  observations: { callingStationId: string | null; lastUpdateAt: Date | null }[],
  deviceMac: string,
  now = new Date(),
): boolean {
  const target = normalizeRebindMac(deviceMac);
  if (!target) return false;
  return observations.some((observation) => {
    if (!observation.callingStationId || !observation.lastUpdateAt) return false;
    const age = now.getTime() - observation.lastUpdateAt.getTime();
    return age >= 0 && age <= REBIND_OBSERVATION_MAX_AGE_MS &&
      normalizeRebindMac(observation.callingStationId) === target;
  });
}

export function rebindClaimUsable(
  claim: { expiresAt: Date; consumedAt: Date | null; attempts: number },
  now = new Date(),
): boolean {
  return claim.consumedAt === null &&
    Number.isFinite(claim.expiresAt.getTime()) && claim.expiresAt.getTime() > now.getTime() &&
    Number.isInteger(claim.attempts) && claim.attempts >= 0 &&
    claim.attempts < REBIND_CLAIM_MAX_ATTEMPTS;
}

export function rebindClaimCodeFormatValid(code: unknown): code is string {
  return typeof code === "string" && /^[A-Za-z0-9_-]{30,40}$/.test(code);
}

export function rebindMacCollisionExists(
  candidate: string,
  ownServiceId: string,
  rows: { id: string; networkIdentity: string }[],
): boolean {
  const target = normalizeRebindMac(candidate);
  return Boolean(target && rows.some((row) => row.id !== ownServiceId &&
    normalizeRebindMac(row.networkIdentity) === target));
}
