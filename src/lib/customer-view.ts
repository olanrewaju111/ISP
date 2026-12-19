// Customer-facing view builders — Phase 4 mobile app (UI-UX §6.4-6.11).
// Serializers guarantee the customer only ever sees their own records and that
// wallet balances are always distinguished from data allowances (UI-UX 6.8).
// The BR-043 connection projection (§27) additionally guarantees the dial-in
// SECRET never travels in any list/summary — a boolean flag is the most the
// customer plane learns from a summary; the secret itself only moves through
// the audited, rate-limited credentials endpoint.
import { db } from "@/lib/db";
import { activeRolloverMb, baseUsedMb, billingCycleOf } from "@/lib/rollover";
import { pppoeFreshnessWindowSec, splitFreshSessions } from "@/lib/aaa/radius";

export function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export type ServiceSummary = {
  id: string;
  code: string;
  name: string;
  type: string;
  location: string;
  status: string;
  networkIdentity: string;
  activeSubscription: {
    id: string;
    reference: string;
    product: string;
    productCode: string;
    status: string;
    autoRenew: boolean;
    activationTime: string | null;
    expiryTime: string | null;
    daysRemaining: number | null;
    allowanceMb: number | null; // null = unlimited subject to FUP
    usedMb: number;
    downloadUsedMb: number;
    uploadUsedMb: number;
    promoDataMb: number;
    promoDataUsedMb: number;
    // Data rollover: banked unused paid data + the grace deadline it must be used by
    rolloverMb: number;
    rolloverUsedMb: number;
    rolloverExpiresAt: string | null;
    remainingMb: number | null; // unused paid allowance + active rollover (null = unlimited)
    speed: { downKbps: number | null; upKbps: number | null };
    fup: {
      applicable: boolean;
      state: string;
      thresholdMb: number | null;
      policyName: string | null;
      postSpeedKbps: number | null;
      postAction: string | null;
      periodKey: string | null;
      usedMb: number | null;
      percentUsed: number | null;
    };
  } | null;
  scheduledSubscription: { id: string; reference: string; product: string; activationTime: string | null } | null;
  /** BR-043 self-service projection — PPPOE services only, null otherwise (§27). */
  connection: PppoeConnection | null;
};

export type PppoeConnection = {
  username: string; // the dial-in identity (Service.networkIdentity)
  hasPassword: boolean; // secret provisioned — the secret itself never rides a summary
  boundDevice: string | null; // BR-043 one-device binding (canonical CPE MAC)
  boundDeviceAt: string | null;
  session: {
    online: boolean; // a RadiusSession that reported within the freshness window exists
    startedAt: string | null;
    lastUpdateAt: string | null;
    nas: string | null; // reporting NAS device code
    framedIp: string | null;
  };
};

function fupPeriodKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`; // MONTHLY default key
}

/** Human rollover note for customer surfaces: grace unit follows the plan cycle. */
export function rolloverGraceHint(product: { billingCycle?: string | null; validityDays?: number | null; validityHours?: number | null }): string {
  const cycle = billingCycleOf(product);
  return cycle === "DAILY"
    ? "Unused data rolls over for a grace period measured in hours (daily plan)"
    : `Unused data rolls over for a grace period measured in days (${cycle.toLowerCase()} plan)`;
}

/**
 * Pure display pick: the freshest live session for the connection block, or null.
 * Same freshness doctrine as the BR-043 only-one guard (2× interim, ≥10 min) —
 * the portal and the wire must never disagree about whether a line is online.
 */
export function livePppoeSession<T extends { id: string; startedAt: Date; lastUpdateAt: Date | null }>(
  rows: T[],
  now: Date,
  windowSec: number,
): T | null {
  const { fresh } = splitFreshSessions(rows, now, windowSec);
  return (
    fresh
      .sort((a, b) => (b.lastUpdateAt ?? b.startedAt).getTime() - (a.lastUpdateAt ?? a.startedAt).getTime())[0] ?? null
  );
}

/**
 * BR-043 self-service projection (§27): what the customer portal shows about
 * its own PPPoE line — dial-in username, whether a secret is provisioned
 * (never the secret), the one-device binding and the live session state.
 * Derived from the same liveness window the RADIUS authorize path enforces.
 */
export async function buildPppoeConnection(service: {
  id: string;
  networkIdentity: string;
  radiusSecret?: string | null;
  boundDeviceIdentity: string | null;
  boundDeviceAt: Date | null;
  nasDevice: { code: string; interimIntervalSec: number | null } | null;
}): Promise<PppoeConnection> {
  const windowSec = pppoeFreshnessWindowSec(service.nasDevice?.interimIntervalSec ?? null);
  const activeRows = await db.radiusSession.findMany({
    where: { serviceId: service.id, status: "ACTIVE" },
    include: { nasDevice: { select: { code: true } } },
    orderBy: { startedAt: "desc" },
    take: 50, // display projection, not an inventory — bound the scan
  });
  const live = livePppoeSession(activeRows, new Date(), windowSec);
  return {
    username: service.networkIdentity,
    hasPassword: Boolean(service.radiusSecret),
    boundDevice: service.boundDeviceIdentity,
    boundDeviceAt: service.boundDeviceAt?.toISOString() ?? null,
    session: {
      online: Boolean(live),
      startedAt: live?.startedAt.toISOString() ?? null,
      lastUpdateAt: live?.lastUpdateAt?.toISOString() ?? null,
      nas: live?.nasDevice?.code ?? null,
      framedIp: live?.framedIp ?? null,
    },
  };
}

export async function buildServiceSummary(serviceId: string): Promise<ServiceSummary> {
  const service = await db.service.findUnique({
    where: { id: serviceId },
    include: {
      nasDevice: { select: { code: true, interimIntervalSec: true } },
      subscriptions: {
        include: {
          product: { include: { fupPolicy: true } },
          fupCounters: true,
        },
        orderBy: { createdAt: "desc" },
      },
    },
  });
  if (!service) throw new Error("service not found");

  const now = new Date();
  const active = service.subscriptions.find((s) => s.status === "ACTIVE" && (!s.expiryTime || s.expiryTime > now)) ?? null;
  const scheduled = service.subscriptions.find((s) => s.status === "SCHEDULED") ?? null;

  const activeSubscription = active
    ? {
        id: active.id,
        reference: active.reference,
        product: active.product.name,
        productCode: active.product.code,
        status: active.status,
        autoRenew: active.autoRenew,
        activationTime: active.activationTime?.toISOString() ?? null,
        expiryTime: active.expiryTime?.toISOString() ?? null,
        daysRemaining: active.expiryTime ? Math.max(0, Math.ceil((active.expiryTime.getTime() - now.getTime()) / 864e5)) : null,
        allowanceMb: active.dataAllowanceMb,
        usedMb: Math.round(active.dataUsedMb),
        downloadUsedMb: Math.round(active.downloadUsedMb),
        uploadUsedMb: Math.round(active.uploadUsedMb),
        promoDataMb: active.promoDataMb,
        promoDataUsedMb: Math.round(active.promoDataUsedMb),
        rolloverMb: Math.round(activeRolloverMb(active, now) * 10) / 10,
        rolloverUsedMb: Math.round(active.rolloverUsedMb * 10) / 10,
        rolloverExpiresAt: active.rolloverExpiresAt?.toISOString() ?? null,
        remainingMb: active.dataAllowanceMb != null
          ? Math.round(((active.dataAllowanceMb ?? 0) - baseUsedMb(active) + activeRolloverMb(active, now)) * 10) / 10
          : null,
        speed: { downKbps: active.speedSnapshotDl, upKbps: active.speedSnapshotUl },
        fup: (() => {
          const policy = active.product.fupPolicy;
          if (!policy) {
            return { applicable: false, state: "NOT_APPLICABLE", thresholdMb: null, policyName: null, postSpeedKbps: null, postAction: null, periodKey: null, usedMb: null, percentUsed: null };
          }
          const key = fupPeriodKey(now);
          const counter = active.fupCounters.find((c) => c.periodKey === key);
          const usedMb = counter?.usedMb ?? 0;
          const percent = Math.min(100, Math.round((usedMb / policy.thresholdMb) * 100));
          return {
            applicable: true,
            state: counter?.state ?? active.fupState,
            thresholdMb: policy.thresholdMb,
            policyName: policy.name,
            postSpeedKbps: policy.postSpeedKbps,
            postAction: policy.postAction,
            periodKey: key,
            usedMb: Math.round(usedMb),
            percentUsed: percent,
          };
        })(),
      }
    : null;

  return {
    id: service.id,
    code: service.code,
    name: service.name,
    type: service.type,
    location: service.locationText,
    status: service.status,
    networkIdentity: service.networkIdentity,
    activeSubscription,
    scheduledSubscription: scheduled
      ? { id: scheduled.id, reference: scheduled.reference, product: scheduled.product.name, activationTime: scheduled.scheduledActivationTime?.toISOString() ?? null }
      : null,
    connection:
      service.type === "PPPOE"
        ? await buildPppoeConnection(service)
        : null,
  };
}
