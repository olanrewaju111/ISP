// Walk-in promos — promotions the captive portal AUTO-APPLIES to a walk-in
// device's plan purchase (FR-PRO-* carried onto the anonymous portal channel).
//
// Why: the promotions engine allocates entitlements to a NAMED customer account
// through a staff action (grantEntitlement). A walk-in visitor has no login —
// every anonymous device shares the single HFX-C-HOTSPOT walk-in account — so
// per-account duplicate control and approval gates cannot work on the portal
// channel. This module gives the Promotion model a WALKIN channel with:
//   • a price discount applied at purchase initiation (the SERVER computes the
//     discounted charge — the buyer never submits an amount, same money
//     discipline as the base rail), and/or
//   • a bonus-data grant confirmed when the payment settles;
//   • redemption caps that count against INTENT (RESERVED at initiation, like
//     the stock reservation) so a flash sale cannot oversell: global
//     maxRedemptions via allocatedCount, per-device maxPerDevice, budgetKobo;
//   • a PromoRedemption ledger row per (promotion, payment) — RESERVED at
//     initiation, CONFIRMED on settlement (bonus granted then), RELEASED when
//     the payment fails/expires (the exact lifecycle the stock reservation
//     follows, including the stale-payment sweep).
// Audit: FR-PRO-012 — every transition is auditable via the ledger row plus
// the audit() calls at the write points.
//
// Discount floor: a FIXED discount larger than the retail price is clamped so
// the buyer still pays MIN_PROMO_PRICE_KOBO (₦1) — a ₦0 charge would strand on
// real provider rails (Flutterwave refuses zero-amount checkouts) and the
// settlement engine treats a zero sale ambiguously. PERCENT discounts are
// constrained to 1..99 at CREATE for the same reason.
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export const WALKIN_CHANNEL = "WALKIN";
/** Discounts never price a paid plan below this charge (see module doc). */
export const MIN_PROMO_PRICE_KOBO = 100;

// ----------------------------------------------------------- config parsing

export type WalkinConfig = {
  planCodes: string[]; // empty = applies to every board plan
  nasCodes: string[]; // empty = applies at every NAS device
};

/** Tolerant parse — a malformed eligibility payload never crashes the board. */
export function walkinConfigOf(eligibilityJson: string | null | undefined): WalkinConfig {
  let raw: unknown = null;
  try {
    raw = JSON.parse(eligibilityJson || "{}");
  } catch {
    return { planCodes: [], nasCodes: [] };
  }
  const obj = (raw ?? {}) as Record<string, unknown>;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 100) : [];
  return { planCodes: arr(obj.planCodes), nasCodes: arr(obj.nasCodes) };
}

export function isWalkinPromo(channelsJson: string | null | undefined): boolean {
  try {
    const arr = JSON.parse(channelsJson || "[]");
    return Array.isArray(arr) && arr.includes(WALKIN_CHANNEL);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ discount math

export type PromoLike = {
  code: string;
  name: string;
  discountType: string | null;
  discountValue: number | null;
};

/**
 * Server-authoritative discount for one plan. Clamped to [0, retail −
 * MIN_PROMO_PRICE_KOBO] so the charge stays a real payment. Returns the
 * discount in kobo (0 when the promo carries no usable discount).
 */
export function discountKoboFor(promo: PromoLike, retailKobo: number): number {
  if (!promo.discountType || promo.discountValue === null || promo.discountValue === undefined) return 0;
  if (!Number.isFinite(retailKobo) || retailKobo <= MIN_PROMO_PRICE_KOBO) return 0;
  let raw = 0;
  if (promo.discountType === "PERCENT") {
    const pct = Math.min(Math.max(promo.discountValue, 0), 100);
    raw = Math.floor((retailKobo * pct) / 100);
  } else if (promo.discountType === "FIXED") {
    raw = Math.max(promo.discountValue, 0);
  }
  const maxDiscount = retailKobo - MIN_PROMO_PRICE_KOBO;
  return Math.min(raw, maxDiscount);
}

export function finalPriceKobo(promo: PromoLike | null, retailKobo: number): number {
  if (!promo) return retailKobo;
  return retailKobo - discountKoboFor(promo, retailKobo);
}

/** Buyer-facing label — "20% off" | "₦100 off" | bonus copy. */
export function discountLabel(promo: PromoLike): string | null {
  if (promo.discountType === "PERCENT" && promo.discountValue && promo.discountValue > 0) {
    return `${Math.min(promo.discountValue, 100)}% off`;
  }
  if (promo.discountType === "FIXED" && promo.discountValue && promo.discountValue > 0) {
    return `₦${Math.round(promo.discountValue / 100).toLocaleString()} off`;
  }
  return null;
}

// -------------------------------------------------------------- eligibility

export type WalkinEligibilityInput = {
  status: string;
  startsAt: Date;
  endsAt: Date;
  channelsJson: string | null | undefined;
  config: WalkinConfig;
};

export type WalkinAttempt = {
  now: Date;
  planCode: string | null; // null = board-wide probe (banner listing)
  nasCode: string | null;
  deviceIdentity: string | null;
};

export type EligibilityVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Pure eligibility evaluation. `reason` codes double as API error codes:
 * PROMO_INACTIVE | PROMO_WINDOW | NOT_WALKIN_PROMO | PLAN_NOT_ELIGIBLE |
 * NAS_NOT_ELIGIBLE.
 */
export function evaluateWalkinEligibility(promo: WalkinEligibilityInput, attempt: WalkinAttempt): EligibilityVerdict {
  if (!isWalkinPromo(promo.channelsJson)) return { ok: false, reason: "NOT_WALKIN_PROMO" };
  if (promo.status !== "ACTIVE") return { ok: false, reason: "PROMO_INACTIVE" };
  if (promo.startsAt.getTime() > attempt.now.getTime() || promo.endsAt.getTime() < attempt.now.getTime()) {
    return { ok: false, reason: "PROMO_WINDOW" };
  }
  if (attempt.planCode && promo.config.planCodes.length && !promo.config.planCodes.includes(attempt.planCode)) {
    return { ok: false, reason: "PLAN_NOT_ELIGIBLE" };
  }
  // NAS targeting is STRICT: a location-scoped promo never auto-applies when the
  // attempt carries no NAS context (the buyer could be anywhere) — the portal
  // board passes ?nas= so the banner stays consistent with checkout.
  if (promo.config.nasCodes.length && (!attempt.nasCode || !promo.config.nasCodes.includes(attempt.nasCode))) {
    return { ok: false, reason: "NAS_NOT_ELIGIBLE" };
  }
  return { ok: true };
}

// ------------------------------------------------------------- board listing

/** Public-safe projection for the portal board (no budget, no internal caps detail beyond what the buyer needs). */
export function walkinPromoBoardRow(p: {
  code: string; name: string; description: string | null;
  discountType: string | null; discountValue: number | null;
  entitlementType: string; entitlementJson: string;
  eligibilityJson: string;
}) {
  const config = walkinConfigOf(p.eligibilityJson);
  let bonusGb: number | null = null;
  try {
    const ent = JSON.parse(p.entitlementJson || "{}") as { dataMb?: number };
    if (p.entitlementType === "DATA" && typeof ent.dataMb === "number" && ent.dataMb > 0) {
      bonusGb = +(ent.dataMb / 1024).toFixed(1);
    }
  } catch { /* bonus stays null */ }
  return {
    code: p.code,
    name: p.name,
    description: p.description,
    discountLabel: discountLabel(p),
    bonusGb,
    planCodes: config.planCodes,
  };
}

/** Highest-discount eligible walk-in promo for one plan (pure over fetched rows). */
export function bestWalkinPromo<
  T extends PromoLike & { status?: string; startsAt: Date; endsAt: Date; channelsJson: string | null; eligibilityJson: string },
>(
  promos: T[],
  planCode: string,
  retailKobo: number,
  now: Date,
  nasCode: string | null = null,
): T | null {
  let best: T | null = null;
  let bestDiscount = 0;
  for (const p of promos) {
    const verdict = evaluateWalkinEligibility(
      { status: p.status ?? "ACTIVE", startsAt: p.startsAt, endsAt: p.endsAt, channelsJson: p.channelsJson, config: walkinConfigOf(p.eligibilityJson) },
      { now, planCode, nasCode, deviceIdentity: null },
    );
    if (!verdict.ok) continue;
    const d = discountKoboFor(p, retailKobo);
    if (d > bestDiscount) {
      best = p;
      bestDiscount = d;
    }
  }
  return best;
}

// --------------------------------------------------- redemption write paths

export type PromoRedemptionRow = {
  id: string;
  promotionId: string;
  paymentId: string | null;
  status: string;
  discountKobo: number;
  bonusDataMb: number;
};

class PromoError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function errorOf(e: unknown): PromoError | null {
  return e instanceof PromoError ? e : null;
}

export type ReserveOutcome = {
  redemption: PromoRedemptionRow;
  discountKobo: number;
  promoCode: string;
  promoName: string;
  bonusDataMb: number;
};

/**
 * Reserve one redemption of `promo` for this payment (RESERVED). Enforces the
 * caps AT RESERVATION TIME — counted against intent, exactly like the stock
 * reservation, so a flash sale cannot oversell:
 *   • maxRedemptions — allocatedCount (RESERVED+CONFIRMED rows) under a guard;
 *   • maxPerDevice  — prior non-released rows for this device identity;
 *   • budgetKobo    — cumulative confirmed+reserved discount spend.
 * The caller created the payment at the DISCOUNTED amount already; if the
 * reserve loses a cap race the caller fails the payment and releases stock.
 */
export async function reserveWalkinRedemption(opts: {
  promo: { id: string; code: string; name: string; discountType: string | null; discountValue: number | null; entitlementType: string; entitlementJson: string; maxRedemptions: number | null; allocatedCount: number; budgetKobo: number | null; maxPerDevice: number | null };
  paymentId: string;
  customerAccountId: string;
  deviceIdentity: string | null;
  retailKobo: number;
  actor: string;
}): Promise<ReserveOutcome> {
  const discount = discountKoboFor(opts.promo, opts.retailKobo);
  let bonusDataMb = 0;
  try {
    const ent = JSON.parse(opts.promo.entitlementJson || "{}") as { dataMb?: number };
    if (opts.promo.entitlementType === "DATA" && typeof ent.dataMb === "number" && ent.dataMb > 0) bonusDataMb = ent.dataMb;
  } catch { /* bonus stays 0 */ }

  // Global redemption cap (FR-PRO-006) — counted from the ledger itself (non-
  // released rows), which is authoritative even if staff lowered maxRedemptions
  // below a stale allocatedCount mid-campaign.
  if (opts.promo.maxRedemptions !== null && opts.promo.maxRedemptions !== undefined) {
    const used = await db.promoRedemption.count({
      where: { promotionId: opts.promo.id, status: { in: ["RESERVED", "CONFIRMED"] } },
    });
    if (used >= opts.promo.maxRedemptions) {
      throw new PromoError("This promotion has sold out — no redemptions left (FR-PRO-006)", "PROMO_EXHAUSTED");
    }
  }

  // Per-device cap (best-effort abuse control: MAC/IP can be spoofed — the cap
  // is a speed bump for bulk abuse, not an identity guarantee; documented).
  if (opts.promo.maxPerDevice !== null && opts.promo.maxPerDevice !== undefined && opts.deviceIdentity) {
    const used = await db.promoRedemption.count({
      where: { promotionId: opts.promo.id, deviceIdentity: opts.deviceIdentity, status: { in: ["RESERVED", "CONFIRMED"] } },
    });
    if (used >= opts.promo.maxPerDevice) {
      throw new PromoError(`This promotion has already been used on this device the maximum number of times`, "PROMO_DEVICE_CAP");
    }
  }

  // Budget gate (discount spend): cumulative non-released discount against budgetKobo.
  if (opts.promo.budgetKobo !== null && discount > 0) {
    const agg = await db.promoRedemption.aggregate({
      where: { promotionId: opts.promo.id, status: { in: ["RESERVED", "CONFIRMED"] } },
      _sum: { discountKobo: true },
    });
    const spent = agg._sum.discountKobo ?? 0;
    if (spent + discount > opts.promo.budgetKobo) {
      throw new PromoError("This promotion's allocation budget is exhausted (FR-PRO-006)", "PROMO_BUDGET_EXHAUSTED");
    }
  }

  try {
    const created = await db.promoRedemption.create({
      data: {
        promotionId: opts.promo.id,
        paymentId: opts.paymentId,
        customerAccountId: opts.customerAccountId,
        deviceIdentity: opts.deviceIdentity,
        channel: WALKIN_CHANNEL,
        discountKobo: discount,
        bonusDataMb,
        status: "RESERVED",
      },
    });
    await db.promotion.update({
      where: { id: opts.promo.id },
      data: { allocatedCount: { increment: 1 } },
    });
    await audit({
      actor: null, action: "PROMO_WALKIN_RESERVED", entityType: "Promotion", entityId: opts.promo.id,
      after: { redemption: created.id, paymentId: opts.paymentId, device: opts.deviceIdentity, discountKobo: discount, bonusDataMb },
      source: "captive_portal",
    });
    return {
      redemption: created,
      discountKobo: discount,
      promoCode: opts.promo.code,
      promoName: opts.promo.name,
      bonusDataMb,
    };
  } catch (err) {
    // P2002 on (promotionId, paymentId): this payment already reserved the promo —
    // an idempotent retry, not an error. Surface the existing row.
    const existing = await db.promoRedemption.findUnique({
      where: { promotionId_paymentId: { promotionId: opts.promo.id, paymentId: opts.paymentId } },
    });
    if (existing) {
      return {
        redemption: existing,
        discountKobo: existing.discountKobo,
        promoCode: opts.promo.code,
        promoName: opts.promo.name,
        bonusDataMb: existing.bonusDataMb,
      };
    }
    throw err;
  }
}

/**
 * RELEASE a payment's reserved redemption (payment failed/expired/reversed) —
 * guarded: only a RESERVED row moves, a CONFIRMED redemption is never undone.
 * Restores the global counter (allocatedCount) so the cap frees up.
 */
export async function releaseWalkinRedemption(reference: string): Promise<boolean> {
  const payment = await db.payment.findUnique({ where: { reference }, select: { id: true } });
  if (!payment) return false;
  const row = await db.promoRedemption.findFirst({
    where: { paymentId: payment.id, status: "RESERVED" },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return false;
  const done = await db.promoRedemption.updateMany({
    where: { id: row.id, status: "RESERVED" },
    data: { status: "RELEASED" },
  });
  if (done.count !== 1) return false;
  await db.promotion.update({
    where: { id: row.promotionId },
    data: { allocatedCount: { decrement: 1 } },
  });
  await audit({
    actor: null, action: "PROMO_WALKIN_RELEASED", entityType: "Promotion", entityId: row.promotionId,
    after: { redemption: row.id, reference, discountKobo: row.discountKobo },
    source: "captive_portal",
  }).catch(() => {});
  return true;
}

/**
 * CONFIRM a payment's redemption at settlement: RESERVED → CONFIRMED (guarded,
 * idempotent — a repeated call is a no-op) and grant the bonus data to the
 * walk-in account as a PromotionalEntitlement (FR-PRO-009: separate from the
 * wallet; consumed by the same FUP/entitlement machinery staff grants use).
 */
export async function confirmWalkinRedemption(reference: string): Promise<{ confirmed: boolean; bonusDataMb: number; entitlementId: string | null }> {
  const result = await db.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { reference }, select: { id: true, customerAccountId: true, status: true, refundedAmount: true, refundReservedAmount: true } });
    if (!payment || payment.status !== "SUCCESSFUL" || payment.refundedAmount > 0 || payment.refundReservedAmount > 0) {
      return { confirmed: false, bonusDataMb: 0, entitlementId: null, promotionId: null, redemptionId: null };
    }
    const row = await tx.promoRedemption.findFirst({
      where: { paymentId: payment.id, status: { in: ["RESERVED", "CONFIRMED"] } },
      orderBy: { createdAt: "desc" },
    });
    if (!row) return { confirmed: false, bonusDataMb: 0, entitlementId: null, promotionId: null, redemptionId: null };
    let redemptionChanged = false;
    if (row.status === "RESERVED") {
      const changed = await tx.promoRedemption.updateMany({
        where: { id: row.id, status: "RESERVED" }, data: { status: "CONFIRMED" },
      });
      if (changed.count !== 1) throw new Error("PROMO_REDEMPTION_CONCURRENT_CHANGE");
      redemptionChanged = true;
    }
    let entitlementId: string | null = null;
    let entitlementCreated = false;
    if (row.bonusDataMb > 0) {
      const promo = await tx.promotion.findUnique({ where: { id: row.promotionId }, select: { id: true, entitlementJson: true } });
      if (promo) {
        let validityDays = 14;
        try {
          const ent = JSON.parse(promo.entitlementJson || "{}") as { validityDays?: number };
          if (typeof ent.validityDays === "number" && ent.validityDays > 0 && ent.validityDays <= 365) validityDays = Math.floor(ent.validityDays);
        } catch { /* safe default */ }
        const grantKey = `WALKIN:${row.id}`;
        const existing = await tx.promotionalEntitlement.findFirst({
          where: { grantKey },
          select: { id: true },
        });
        if (existing) entitlementId = existing.id;
        else {
          const ent = await tx.promotionalEntitlement.create({
            data: {
              promotionId: promo.id, customerAccountId: row.customerAccountId,
              entitlementType: "DATA", dataMbGranted: row.bonusDataMb,
              status: "ACTIVE", grantedBy: grantKey, grantKey,
              expiresAt: new Date(Date.now() + validityDays * 864e5),
            },
          });
          entitlementId = ent.id;
          entitlementCreated = true;
        }
      }
    }
    if (redemptionChanged || entitlementCreated) {
      await tx.auditLog.create({
        data: {
          actorType: "SYSTEM", actorId: null, actorName: "captive_portal",
          action: "PROMO_WALKIN_CONFIRMED", entityType: "Promotion", entityId: row.promotionId,
          afterJson: JSON.stringify({ redemption: row.id, reference, bonusDataMb: row.bonusDataMb, entitlementId, redemptionChanged, entitlementCreated }),
          source: "captive_portal",
        },
      });
    }
    return { confirmed: true, bonusDataMb: row.bonusDataMb, entitlementId, promotionId: row.promotionId, redemptionId: row.id };
  });
  return { confirmed: result.confirmed, bonusDataMb: result.bonusDataMb, entitlementId: result.entitlementId };
}

export { PromoError, errorOf };
