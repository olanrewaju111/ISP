// GET/POST /api/promotions — FR-PRO-001..013 (+ allocate, + walk-in channel)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { isWalkinPromo, WALKIN_CHANNEL } from "@/lib/walkin-promos";

const PROMO_CHANNELS = ["WALKIN"] as const;

type StrArr = string[];
function strArray(v: unknown, field: string, maxLen = 100): StrArr {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ApiError("VALIDATION", `${field} must be an array`);
  const out = v.map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  if (out.length > maxLen) throw new ApiError("VALIDATION", `${field} accepts at most ${maxLen} entries`);
  return out;
}

/**
 * Walk-in-channel create-time validation (FR-PRO gates carried onto the
 * anonymous portal channel — see src/lib/walkin-promos.ts):
 *   • approvalRequired is rejected — auto-redemption has no approver in the
 *     loop; use staff-channel promotions for approval-gated grants (FR-PRO-008);
 *   • minTenureDays and customerTypes are rejected — every anonymous device
 *     shares one walk-in account, so per-account criteria are meaningless
 *     (abuse is bounded by maxRedemptions/maxPerDevice/budget instead);
 *   • the buyer-facing benefit must be a price discount (PERCENT 1..99 /
 *     FIXED kobo) and/or a DATA bonus — TIME/SPEED/COMBINED entitlements need
 *     provisioning semantics an anonymous portal session does not have;
 *   • planCodes/nasCodes target the promo to plans and hotspot locations.
 */
function validateWalkinCreate(body: Record<string, unknown>): {
  channels: StrArr; discountType: string | null; discountValue: number | null; maxPerDevice: number | null;
} {
  const channels = strArray(body.channels, "channels");
  for (const c of channels) {
    if (!(PROMO_CHANNELS as readonly string[]).includes(c)) {
      throw new ApiError("VALIDATION", `Unknown sales channel '${c}'`);
    }
  }
  const isWalkin = channels.includes(WALKIN_CHANNEL);
  const discountTypeRaw = body.discountType === undefined || body.discountType === null || body.discountType === "" ? null : String(body.discountType).toUpperCase();
  const maxPerDeviceRaw = body.maxPerDevice;

  if (!isWalkin) {
    if (discountTypeRaw || maxPerDeviceRaw !== undefined) {
      throw new ApiError("VALIDATION", "discountType/discountValue/maxPerDevice are walk-in-channel fields — add 'WALKIN' to channels");
    }
    return { channels, discountType: null, discountValue: null, maxPerDevice: null };
  }

  if (body.approvalRequired) {
    throw new ApiError("VALIDATION", "Walk-in promotions are applied automatically — approval gates cannot apply. Create a staff-channel promotion instead (FR-PRO-008)");
  }
  const elig = (body.eligibility ?? {}) as Record<string, unknown>;
  if (elig.minTenureDays !== undefined && elig.minTenureDays !== null) {
    throw new ApiError("VALIDATION", "minTenureDays is meaningless for anonymous walk-in devices — omit it");
  }
  if (Array.isArray(elig.customerTypes) && (elig.customerTypes as unknown[]).length) {
    throw new ApiError("VALIDATION", "customerTypes eligibility does not apply to walk-in devices — use planCodes/nasCodes targeting");
  }

  let discountType: string | null = null;
  let discountValue: number | null = null;
  if (discountTypeRaw) {
    if (!["PERCENT", "FIXED"].includes(discountTypeRaw)) {
      throw new ApiError("VALIDATION", "discountType must be PERCENT or FIXED");
    }
    const v = Number(body.discountValue);
    if (!Number.isInteger(v) || v <= 0) throw new ApiError("VALIDATION", "discountValue must be a positive integer");
    if (discountTypeRaw === "PERCENT") {
      if (v > 99) throw new ApiError("VALIDATION", "PERCENT discounts are capped at 99 — a free plan is a COMPLIMENTARY product, not a promo");
      discountValue = v;
    } else {
      if (v < 100 || v > 10_000_000) throw new ApiError("VALIDATION", "FIXED discountValue must be between ₦1 and ₦100,000 (kobo)");
      discountValue = v;
    }
    discountType = discountTypeRaw;
  }

  const entType = String(body.entitlementType ?? "DATA").toUpperCase();
  const ent = (body.entitlement ?? {}) as Record<string, unknown>;
  const dataMb = Number(ent.dataMb ?? 0);
  if (!discountType) {
    // No price discount — a walk-in promo must still give the buyer something.
    if (!(entType === "DATA" && dataMb > 0)) {
      throw new ApiError("VALIDATION", "A walk-in promotion needs a benefit: a discount (discountType+discountValue) or a DATA bonus (entitlementType DATA with dataMb > 0)");
    }
  } else if (entType !== "DATA" && entType !== "NONE") {
    throw new ApiError("VALIDATION", "Walk-in promotions support DATA bonuses only (TIME/SPEED/COMBINED need a provisioned session) — use entitlementType DATA or NONE");
  }

  let maxPerDevice: number | null = null;
  if (maxPerDeviceRaw !== undefined && maxPerDeviceRaw !== null && maxPerDeviceRaw !== "") {
    const m = Number(maxPerDeviceRaw);
    if (!Number.isInteger(m) || m < 1 || m > 1000) throw new ApiError("VALIDATION", "maxPerDevice must be an integer between 1 and 1000");
    maxPerDevice = m;
  }

  return { channels, discountType, discountValue, maxPerDevice };
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "promotions.read");
    const promotions = await db.promotion.findMany({
      include: { _count: { select: { entitlements: true, redemptions: true } } },
      orderBy: { createdAt: "desc" },
    });
    const entitlements = await db.promotionalEntitlement.findMany({
      include: {
        promotion: { select: { name: true, code: true } },
        account: { include: { customer: { select: { name: true, code: true } } } },
        subscription: { select: { reference: true } },
      },
      orderBy: { grantedAt: "desc" },
      take: 50,
    });
    // Walk-in redemption ledger — the portal-channel audit trail (FR-PRO-012).
    const redemptions = await db.promoRedemption.findMany({
      include: {
        promotion: { select: { name: true, code: true } },
        payment: { select: { reference: true, amount: true, status: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return ok({
      promotions: promotions.map((p) => ({
        id: p.id, code: p.code, name: p.name, description: p.description, status: p.status,
        eligibility: JSON.parse(p.eligibilityJson || "{}"),
        entitlementType: p.entitlementType, entitlement: JSON.parse(p.entitlementJson || "{}"),
        startsAt: p.startsAt, endsAt: p.endsAt,
        maxRedemptions: p.maxRedemptions, allocatedCount: p.allocatedCount,
        budgetNaira: p.budgetKobo ? p.budgetKobo / 100 : null,
        approvalRequired: p.approvalRequired, createdBy: p.createdBy,
        entitlementCount: p._count.entitlements,
        // walk-in channel projection
        channels: JSON.parse(p.channelsJson || "[]"),
        discountType: p.discountType, discountValue: p.discountValue,
        maxPerDevice: p.maxPerDevice,
        redemptionCount: p._count.redemptions,
        isWalkin: isWalkinPromo(p.channelsJson),
      })),
      entitlements: entitlements.map((e) => ({
        id: e.id, promotion: e.promotion?.name, code: e.promotion?.code,
        customer: e.account.customer.name, customerCode: e.account.customer.code,
        subscription: e.subscription?.reference, type: e.entitlementType,
        grantedGb: +(e.dataMbGranted / 1024).toFixed(1), usedGb: +(e.dataMbUsed / 1024).toFixed(1),
        status: e.status, grantedBy: e.grantedBy, grantedAt: e.grantedAt, expiresAt: e.expiresAt,
      })),
      redemptions: redemptions.map((r) => ({
        id: r.id, promotion: r.promotion?.name, code: r.promotion?.code,
        payment: r.payment?.reference ?? null,
        paymentStatus: r.payment?.status ?? null,
        device: r.deviceIdentity,
        channel: r.channel,
        discountNaira: r.discountKobo / 100,
        bonusGb: +(r.bonusDataMb / 1024).toFixed(2),
        status: r.status,
        createdAt: r.createdAt,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await req.json();
    const action = String(body.action ?? "CREATE");

    if (action === "CREATE") {
      const user = await requirePermission(req, "promotions.write");
      if (!body.code || !body.name) throw new ApiError("VALIDATION", "code and name are required");
      const status = String(body.status ?? "DRAFT");
      if (!["DRAFT", "ACTIVE", "PAUSED", "ENDED"].includes(status)) throw new ApiError("VALIDATION", "Invalid promotion status");
      const dup = await db.promotion.findUnique({ where: { code: String(body.code).toUpperCase() } });
      if (dup) throw new ApiError("CODE_TAKEN", "Promotion code exists");
      // Sweep round 3: startsAt/endsAt reached Prisma as Invalid Date (500) for
      // garbage input, and a negative budget was accepted verbatim.
      const startsAt = body.startsAt ? new Date(String(body.startsAt)) : new Date();
      const endsAt = body.endsAt ? new Date(String(body.endsAt)) : new Date(Date.now() + 30 * 864e5);
      if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
        throw new ApiError("VALIDATION", "startsAt and endsAt must be valid ISO dates");
      }
      if (endsAt.getTime() <= startsAt.getTime()) {
        throw new ApiError("VALIDATION", "endsAt must be after startsAt");
      }
      let budgetKobo: number | null = null;
      if (body.budgetNaira !== undefined && body.budgetNaira !== null) {
        const b = Number(body.budgetNaira);
        if (!Number.isFinite(b) || b <= 0 || b > 1_000_000_000) throw new ApiError("VALIDATION", "budgetNaira must be a positive amount");
        budgetKobo = Math.round(b * 100);
      }
      const walkin = validateWalkinCreate(body as Record<string, unknown>);
      const entType = walkin.channels.includes(WALKIN_CHANNEL)
        ? String(body.entitlementType ?? "DATA").toUpperCase()
        : String(body.entitlementType ?? "DATA").toUpperCase();
      if (walkin.channels.includes(WALKIN_CHANNEL) && !["DATA", "NONE"].includes(entType)) {
        throw new ApiError("VALIDATION", "Walk-in promotions support entitlementType DATA (bonus) or NONE (price discount only)");
      }
      const promo = await db.promotion.create({
        data: {
          code: String(body.code).toUpperCase(),
          name: String(body.name),
          description: body.description ?? null,
          status,
          eligibilityJson: JSON.stringify(body.eligibility ?? {}),
          entitlementType: entType,
          entitlementJson: JSON.stringify(body.entitlement ?? {}),
          startsAt,
          endsAt,
          maxRedemptions: body.maxRedemptions ?? null,
          budgetKobo,
          approvalRequired: Boolean(body.approvalRequired),
          channelsJson: JSON.stringify(walkin.channels),
          discountType: walkin.discountType,
          discountValue: walkin.discountValue,
          maxPerDevice: walkin.maxPerDevice,
          createdBy: user.name,
        },
      });
      await audit({ actor: user, action: "PROMOTION_CREATE", entityType: "Promotion", entityId: promo.id, after: { code: promo.code, channels: walkin.channels, discount: `${walkin.discountType ?? "-"}:${walkin.discountValue ?? "-"}` } });
      return ok({ promotion: { id: promo.id, code: promo.code } }, 201);
    }

    if (action === "UPDATE") {
      const user = await requirePermission(req, "promotions.write");
      if (!body.promotionId) throw new ApiError("VALIDATION", "promotionId is required");
      const existing = await db.promotion.findUnique({ where: { id: String(body.promotionId) } });
      if (!existing) throw new ApiError("NOT_FOUND", "Promotion not found", 404);
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) data.name = String(body.name);
      if (body.description !== undefined) data.description = body.description === null ? null : String(body.description);
      for (const field of ["startsAt", "endsAt"] as const) {
        if (body[field] !== undefined) {
          const d = new Date(String(body[field]));
          if (Number.isNaN(d.getTime())) throw new ApiError("VALIDATION", `${field} must be a valid ISO date`);
          data[field] = d;
        }
      }
      if (data.startsAt && data.endsAt && (data.endsAt as Date).getTime() <= (data.startsAt as Date).getTime()) {
        throw new ApiError("VALIDATION", "endsAt must be after startsAt");
      }
      if (data.startsAt && !data.endsAt && existing.endsAt.getTime() <= (data.startsAt as Date).getTime()) {
        throw new ApiError("VALIDATION", "startsAt must be before the existing endsAt");
      }
      if (data.endsAt && !data.startsAt && (data.endsAt as Date).getTime() <= existing.startsAt.getTime()) {
        throw new ApiError("VALIDATION", "endsAt must be after the existing startsAt");
      }
      if (body.maxRedemptions !== undefined) {
        if (body.maxRedemptions === null) data.maxRedemptions = null;
        else {
          const m = Number(body.maxRedemptions);
          if (!Number.isInteger(m) || m < 0) throw new ApiError("VALIDATION", "maxRedemptions must be a non-negative integer");
          data.maxRedemptions = m;
        }
      }
      if (body.budgetNaira !== undefined) {
        if (body.budgetNaira === null) data.budgetKobo = null;
        else {
          const b = Number(body.budgetNaira);
          if (!Number.isFinite(b) || b <= 0 || b > 1_000_000_000) throw new ApiError("VALIDATION", "budgetNaira must be a positive amount");
          data.budgetKobo = Math.round(b * 100);
        }
      }
      if (isWalkinPromo(existing.channelsJson)) {
        if (body.maxPerDevice !== undefined) {
          if (body.maxPerDevice === null) data.maxPerDevice = null;
          else {
            const m = Number(body.maxPerDevice);
            if (!Number.isInteger(m) || m < 1 || m > 1000) throw new ApiError("VALIDATION", "maxPerDevice must be an integer between 1 and 1000");
            data.maxPerDevice = m;
          }
        }
        if (body.discountType !== undefined || body.discountValue !== undefined) {
          const dt = body.discountType === undefined ? existing.discountType : (body.discountType === null || body.discountType === "" ? null : String(body.discountType).toUpperCase());
          const dv = body.discountValue === undefined ? existing.discountValue : (body.discountValue === null ? null : Number(body.discountValue));
          if (dt) {
            if (!["PERCENT", "FIXED"].includes(dt)) throw new ApiError("VALIDATION", "discountType must be PERCENT or FIXED");
            const v = dv === null || dv === undefined ? existing.discountValue : dv;
            if (!Number.isInteger(Number(v)) || Number(v) <= 0) throw new ApiError("VALIDATION", "discountValue must be a positive integer");
            if (dt === "PERCENT" && Number(v) > 99) throw new ApiError("VALIDATION", "PERCENT discounts are capped at 99");
            if (dt === "FIXED" && (Number(v) < 100 || Number(v) > 10_000_000)) throw new ApiError("VALIDATION", "FIXED discountValue must be between ₦1 and ₦100,000 (kobo)");
            data.discountType = dt;
            data.discountValue = Number(v);
          } else {
            data.discountType = null;
            data.discountValue = null;
          }
        }
      }
      const promo = await db.promotion.update({ where: { id: existing.id }, data });
      await audit({ actor: user, action: "PROMOTION_UPDATE", entityType: "Promotion", entityId: promo.id, before: { name: existing.name, maxRedemptions: existing.maxRedemptions, maxPerDevice: existing.maxPerDevice, discountType: existing.discountType, discountValue: existing.discountValue }, after: data });
      return ok({ promotion: { id: promo.id, code: promo.code } });
    }

    if (action === "ALLOCATE") {
      const user = await requirePermission(req, "promotions.write");
      const { grantEntitlement } = await import("@/lib/promotions");
      const existing = await db.promotion.findUnique({ where: { id: String(body.promotionId) }, select: { channelsJson: true, code: true } });
      if (existing && isWalkinPromo(existing.channelsJson)) {
        throw new ApiError("VALIDATION", `'${existing.code}' is a walk-in promotion — it is redeemed automatically on the captive portal, not allocated to named accounts`);
      }
      const result = await grantEntitlement({
        promotionId: String(body.promotionId),
        accountId: String(body.accountId),
        actor: user,
      });
      return ok(result, 201);
    }

    if (action === "SET_STATUS") {
      const user = await requirePermission(req, "promotions.write");
      const status = String(body.status ?? "");
      if (!["DRAFT", "ACTIVE", "PAUSED", "ENDED"].includes(status)) {
        throw new ApiError("VALIDATION", "status must be one of DRAFT, ACTIVE, PAUSED, ENDED");
      }
      if (!body.promotionId) throw new ApiError("VALIDATION", "promotionId is required");
      const existing = await db.promotion.findUnique({ where: { id: String(body.promotionId) } });
      if (!existing) throw new ApiError("NOT_FOUND", "Promotion not found", 404);
      const promo = await db.promotion.update({ where: { id: existing.id }, data: { status } });
      await audit({ actor: user, action: "PROMOTION_STATUS", entityType: "Promotion", entityId: promo.id, before: { status: existing.status }, after: { status: promo.status } });
      return ok({ promotion: { id: promo.id, status: promo.status } });
    }

    throw new ApiError("VALIDATION", `Unknown action '${action}'`);
  });
}
