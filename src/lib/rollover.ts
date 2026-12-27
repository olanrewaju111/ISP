// Data rollover engine — unused paid data carries into the next cycle with a
// configurable grace period. Cycle units: DAILY plans measure grace in HOURS,
// WEEKLY and MONTHLY plans measure grace in DAYS (SystemSetting, category BILLING).
//
// Hard exclusions (never roll over, regardless of the plan flag):
//   free plans (retail price 0) · promotional · unlimited · bonus · complimentary ·
//   reward plans · bundles · allocations. Mapping to the data model:
//   - category PROMOTIONAL / COMPLIMENTARY / UNLIMITED
//   - source PROMOTION / COMPLIMENTARY / ADMIN_GRANT (bonus, reward, allocation)
//   - retailPrice 0 (free)
//   - dataAllowanceMb null (unlimited, subject to FUP)
//   - promotional/bonus data balances (promoDataMb) are tracked separately and are
//     never banked — only unused PAID allowance rolls over.
//
// Pool semantics (Subscription.rolloverMb / rolloverUsedMb / rolloverExpiresAt):
//   - usage draws promotional data first, then the banked pool, then paid allowance;
//   - dataUsedMb stays TOTAL usage; promoDataUsedMb is a subset of that total;
//   - paid-allowance consumption = dataUsedMb − promoDataUsedMb − rolloverUsedMb;
//   - when rolloverExpiresAt passes, the unconsumed pool remainder forfeits
//     (runRolloverSweep) — a ROLLOVER_FORFEITED event is written per subscription.
import { db } from "@/lib/db";
import type { Prisma } from "@/lib/prisma-client";
import { getNumberSetting } from "@/lib/settings";

export type BillingCycle = "DAILY" | "WEEKLY" | "MONTHLY";

export const ROLLOVER_GRACE_SETTINGS = {
  DAILY: { key: "rollover_grace_daily_hours", dflt: 24, label: "Rollover grace for daily plans (hours)" },
  WEEKLY: { key: "rollover_grace_weekly_days", dflt: 7, label: "Rollover grace for weekly plans (days)" },
  MONTHLY: { key: "rollover_grace_monthly_days", dflt: 7, label: "Rollover grace for monthly plans (days)" },
} as const;

/** Billing cycle of a plan — explicit field wins, otherwise derived from validity. */
export function billingCycleOf(product: { billingCycle?: string | null; validityDays?: number | null; validityHours?: number | null }): BillingCycle {
  const bc = product.billingCycle;
  if (bc === "DAILY" || bc === "WEEKLY" || bc === "MONTHLY") return bc;
  if (product.validityHours && product.validityHours > 0) {
    if (product.validityHours <= 48) return "DAILY";
    if (product.validityHours <= 24 * 7) return "WEEKLY";
    return "MONTHLY";
  }
  const d = product.validityDays ?? 30;
  if (d <= 1) return "DAILY";
  if (d <= 7) return "WEEKLY";
  return "MONTHLY";
}

/** Grace period in milliseconds for a cycle — daily plans in hours, weekly/monthly in days. */
export async function rolloverGraceMs(cycle: BillingCycle): Promise<number> {
  const cfg = ROLLOVER_GRACE_SETTINGS[cycle];
  const n = await getNumberSetting(cfg.key, cfg.dflt);
  return Math.max(0, n) * (cycle === "DAILY" ? 36e5 : 864e5);
}

const CATEGORY_EXCLUSIONS = new Set(["PROMOTIONAL", "COMPLIMENTARY", "UNLIMITED", "SOCIAL"]);
const SOURCE_EXCLUSIONS = new Set(["PROMOTION", "COMPLIMENTARY", "ADMIN_GRANT"]);

export type RolloverEligibilityInput = {
  source: string;
  priceAtPurchase: number;
  dataAllowanceMb: number | null;
  product: { category: string; rolloverEnabled: boolean; retailPrice?: number | null; dataAllowanceMb?: number | null };
};

/** Hard exclusion gate — free/promotional/unlimited/bonus/complimentary/reward/bundle/allocation never roll. */
export function rolloverEligibility(sub: RolloverEligibilityInput): { eligible: boolean; reason?: string } {
  const p = sub.product;
  if (CATEGORY_EXCLUSIONS.has(p.category)) return { eligible: false, reason: `CATEGORY_${p.category}` };
  if (SOURCE_EXCLUSIONS.has(sub.source)) return { eligible: false, reason: `SOURCE_${sub.source}` };
  if (sub.priceAtPurchase === 0 || p.retailPrice === 0) return { eligible: false, reason: "FREE_PLAN" };
  if ((sub.dataAllowanceMb ?? p.dataAllowanceMb ?? null) === null) return { eligible: false, reason: "UNLIMITED_ALLOWANCE" };
  if (!p.rolloverEnabled) return { eligible: false, reason: "ROLLOVER_DISABLED" };
  return { eligible: true };
}

/** Unconsumed banked balance available right now (0 once the grace deadline passes). */
export function activeRolloverMb(
  sub: { rolloverMb: number; rolloverUsedMb: number; rolloverExpiresAt: Date | null },
  now: Date = new Date(),
): number {
  if (!sub.rolloverExpiresAt || sub.rolloverExpiresAt.getTime() <= now.getTime()) return 0;
  return Math.max(0, sub.rolloverMb - sub.rolloverUsedMb);
}

/** Portion of total usage charged to the paid allowance (total minus what the pool covered). */
export function baseUsedMb(sub: { dataUsedMb: number; rolloverUsedMb: number; promoDataUsedMb?: number }): number {
  const total = Math.max(0, sub.dataUsedMb);
  const promo = Math.min(total, Math.max(0, sub.promoDataUsedMb ?? 0));
  const rollover = Math.min(Math.max(0, total - promo), Math.max(0, sub.rolloverUsedMb));
  return Math.max(0, total - promo - rollover);
}

/** Remaining data right now: unused paid allowance + active banked pool. */
export function remainingMb(
  sub: { dataAllowanceMb: number | null; dataUsedMb: number; rolloverMb: number; rolloverUsedMb: number; rolloverExpiresAt: Date | null },
  now: Date = new Date(),
): number {
  const base = (sub.dataAllowanceMb ?? 0) - baseUsedMb(sub);
  return Math.max(0, base) + activeRolloverMb(sub, now);
}

/** Unused data bankable at a cycle boundary: unused paid allowance + still-active pool remainder. */
export function bankableUnusedMb(
  sub: { dataAllowanceMb: number | null; dataUsedMb: number; rolloverMb: number; rolloverUsedMb: number; rolloverExpiresAt: Date | null },
  now: Date = new Date(),
): number {
  const baseRemaining = (sub.dataAllowanceMb ?? 0) - baseUsedMb(sub);
  return Math.max(0, baseRemaining) + activeRolloverMb(sub, now);
}

export type BankOutcome = {
  bankedMb: number; // freshly banked from the ending cycle (0 when skipped/ineligible)
  carriedMb: number; // leftover from an earlier bank, still inside its grace
  rolloverMb: number; // pool total to persist
  rolloverUsedMb: number; // pool consumption to persist
  rolloverExpiresAt: Date | null;
  reason?: string;
};

/**
 * Bank unused data at a cycle boundary.
 *  - trigger EXPIRY: called by runExpiryProcessor when a subscription lapses; pool
 *    consumption counters stay (the lapsed cycle keeps its usage trail) and the
 *    fresh unused amount is appended on top of any still-active carried balance.
 *  - trigger RENEWAL: called by renewSubscription before cycle counters reset; the
 *    pool is normalised to (carried + fresh) with a zeroed consumption counter.
 * A merged pool adopts the EARLIEST active grace deadline — no banked balance ever
 * outlives the grace period measured from the boundary that created it.
 * Double-banking guard: if this cycle's unused data was already banked at expiry
 * (rolloverBankedCycleExpiry matches), renewal banking only normalises the pool.
 */
export async function bankCycleRollover(opts: {
  subscriptionId: string;
  boundary: Date; // cycle boundary instant (old expiryTime at expiry / new cycle start at renewal)
  trigger: "EXPIRY" | "RENEWAL";
  actor: string;
  correlationId?: string;
  tx?: Prisma.TransactionClient;
}): Promise<BankOutcome> {
  const client = opts.tx ?? db;
  const sub = await client.subscription.findUnique({ where: { id: opts.subscriptionId }, include: { product: true } });
  if (!sub) {
    return { bankedMb: 0, carriedMb: 0, rolloverMb: 0, rolloverUsedMb: 0, rolloverExpiresAt: null, reason: "NOT_FOUND" };
  }
  const now = new Date();
  const carried = activeRolloverMb(sub, now);
  const el = rolloverEligibility(sub);

  // Cycle whose unused data was already banked at expiry — renewal must not re-bank it.
  const alreadyBanked = !!sub.rolloverBankedCycleExpiry && !!sub.expiryTime
    && sub.rolloverBankedCycleExpiry.getTime() === sub.expiryTime.getTime();

  // fresh is computed from bankableUnusedMb(), which ALREADY includes the still-active
  // carried remainder — formulas below must never add `carried` on top again (that
  // double-count inflated the pool on every renewal, found by the L5 adversarial sweep).
  const recompute = el.eligible && !alreadyBanked;
  let fresh = 0;
  if (recompute) {
    const unused = bankableUnusedMb(sub, now);
    const cap = sub.product.rolloverMaxMb;
    fresh = cap == null ? unused : Math.min(unused, cap);
  }

  if (!el.eligible) {
    // Ineligible plans keep an already-banked balance until its own deadline — no new banking.
    if (opts.trigger === "RENEWAL") {
      // Normalise the pool into the new cycle so grace-period usage keeps its trail.
      if (sub.rolloverMb !== carried || sub.rolloverUsedMb !== 0) {
        await client.subscription.update({
          where: { id: sub.id },
          data: { rolloverMb: carried, rolloverUsedMb: 0 },
        });
      }
      return { bankedMb: 0, carriedMb: carried, rolloverMb: carried, rolloverUsedMb: 0, rolloverExpiresAt: sub.rolloverExpiresAt, reason: el.reason };
    }
    return { bankedMb: 0, carriedMb: carried, rolloverMb: sub.rolloverMb, rolloverUsedMb: sub.rolloverUsedMb, rolloverExpiresAt: sub.rolloverExpiresAt, reason: el.reason };
  }

  const cycle = billingCycleOf(sub.product);
  const graceMs = await rolloverGraceMs(cycle);
  const boundaryDeadline = new Date(opts.boundary.getTime() + graceMs);
  const deadline = carried > 0 && sub.rolloverExpiresAt
    ? new Date(Math.min(sub.rolloverExpiresAt.getTime(), boundaryDeadline.getTime()))
    : boundaryDeadline;

  if (fresh <= 0 && carried <= 0 && alreadyBanked) {
    return { bankedMb: 0, carriedMb: 0, rolloverMb: sub.rolloverMb, rolloverUsedMb: sub.rolloverUsedMb, rolloverExpiresAt: sub.rolloverExpiresAt, reason: "NOTHING_UNUSED" };
  }

  const normalized = opts.trigger === "RENEWAL";
  // RENEWAL: pool normalises into the new cycle with a zeroed consumption counter —
  // the persisted total is exactly `fresh` (unused paid allowance + carried remainder,
  // cap applied). When this cycle was already banked at expiry (`alreadyBanked`),
  // nothing new banks: keep the carried balance as-is so a renewal inside the grace
  // window inherits it instead of wiping it.
  // EXPIRY: consumption counters stay (the lapsed cycle keeps its usage trail), so the
  // pool grows by the freshly bankable amount only: total = used + fresh.
  const poolUsed = normalized ? 0 : sub.rolloverUsedMb;
  const poolTotal = normalized
    ? (recompute ? fresh : carried)
    : (recompute ? sub.rolloverUsedMb + fresh : sub.rolloverMb);

  await client.subscription.update({
    where: { id: sub.id },
    data: {
      rolloverMb: poolTotal,
      rolloverUsedMb: poolUsed,
      rolloverExpiresAt: deadline,
      rolloverBankedCycleExpiry: sub.expiryTime ?? opts.boundary,
    },
  });

  if (fresh > 0) {
    const eventWrite = client.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id,
        event: "ROLLOVER_BANKED",
        fromStatus: sub.status, toStatus: sub.status,
        actor: opts.actor,
        note: `Banked ${round1(fresh)} MB unused${carried > 0 ? ` + ${round1(carried)} MB carried` : ""} — usable for ${describeGrace(cycle, graceMs)} until ${deadline.toISOString().slice(0, 16).replace("T", " ")} UTC${sub.product.rolloverMaxMb != null ? ` (cap ${round1(sub.product.rolloverMaxMb)} MB)` : ""}`,
        correlationId: opts.correlationId,
      },
    });
    // In a caller-supplied transaction, event persistence is part of the
    // financial state change and must abort the transaction on failure.
    if (opts.tx) await eventWrite;
    else await eventWrite.catch(() => { });
  }
  return { bankedMb: fresh, carriedMb: carried, rolloverMb: poolTotal, rolloverUsedMb: poolUsed, rolloverExpiresAt: deadline };
}

/** Forfeit unconsumed banked balances whose grace deadline has passed. */
export async function runRolloverSweep(correlationId?: string): Promise<{ forfeited: number; mb: number }> {
  const now = new Date();
  const stale = await db.subscription.findMany({
    where: { rolloverExpiresAt: { lt: now } },
    select: { id: true, status: true, rolloverMb: true, rolloverUsedMb: true, rolloverExpiresAt: true, reference: true },
    take: 200,
  });
  let forfeited = 0, mb = 0;
  for (const sub of stale) {
    const loss = sub.rolloverMb - sub.rolloverUsedMb;
    if (loss <= 0.001) continue;
    // Guarded forfeit: the write only lands when the deadline is UNCHANGED — if
    // banking re-banked this pool between our fetch and the update (new future
    // deadline), the guarded update matches 0 rows and the fresh pool survives.
    // Keep rolloverUsedMb: paid-allowance consumption (dataUsedMb − rolloverUsedMb) must stay correct.
    const done = await db.subscription.updateMany({
      where: { id: sub.id, rolloverExpiresAt: sub.rolloverExpiresAt ?? new Date(0) },
      data: { rolloverMb: sub.rolloverUsedMb },
    });
    if (done.count === 0) continue;
    await db.subscriptionEvent.create({
      data: {
        subscriptionId: sub.id, event: "ROLLOVER_FORFEITED",
        fromStatus: sub.status, toStatus: sub.status,
        actor: "rollover-sweep",
        note: `${round1(loss)} MB unused rollover forfeited — grace period elapsed (${sub.rolloverExpiresAt?.toISOString().slice(0, 16).replace("T", " ")} UTC)`,
        correlationId,
      },
    }).catch(() => { });
    forfeited += 1;
    mb += loss;
  }
  return { forfeited, mb: Math.round(mb * 10) / 10 };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function describeGrace(cycle: BillingCycle, graceMs: number): string {
  if (cycle === "DAILY") return `${Math.round(graceMs / 36e5)}h`;
  return `${Math.round(graceMs / 864e5)}d`;
}
