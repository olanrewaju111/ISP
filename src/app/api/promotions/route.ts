// GET/POST /api/promotions — FR-PRO-001..013 (+ allocate)
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "products.read");
    const promotions = await db.promotion.findMany({
      include: { _count: { select: { entitlements: true } } },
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
      })),
      entitlements: entitlements.map((e) => ({
        id: e.id, promotion: e.promotion?.name, code: e.promotion?.code,
        customer: e.account.customer.name, customerCode: e.account.customer.code,
        subscription: e.subscription?.reference, type: e.entitlementType,
        grantedGb: +(e.dataMbGranted / 1024).toFixed(1), usedGb: +(e.dataMbUsed / 1024).toFixed(1),
        status: e.status, grantedBy: e.grantedBy, grantedAt: e.grantedAt, expiresAt: e.expiresAt,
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
      const promo = await db.promotion.create({
        data: {
          code: String(body.code).toUpperCase(),
          name: String(body.name),
          description: body.description ?? null,
          status,
          eligibilityJson: JSON.stringify(body.eligibility ?? {}),
          entitlementType: body.entitlementType ?? "DATA",
          entitlementJson: JSON.stringify(body.entitlement ?? {}),
          startsAt,
          endsAt,
          maxRedemptions: body.maxRedemptions ?? null,
          budgetKobo,
          approvalRequired: Boolean(body.approvalRequired),
          createdBy: user.name,
        },
      });
      await audit({ actor: user, action: "PROMOTION_CREATE", entityType: "Promotion", entityId: promo.id, after: { code: promo.code } });
      return ok({ promotion: { id: promo.id, code: promo.code } }, 201);
    }

    if (action === "ALLOCATE") {
      const user = await requirePermission(req, "promotions.write");
      const { grantEntitlement } = await import("@/lib/promotions");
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
