// GET /api/mobile/promotions — eligible promotions + entitlements (UI-UX §6.12)
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const now = new Date();
    const [customer, entitlements, activePromotions] = await Promise.all([
      db.customer.findUnique({ where: { id: ctx.account.customerId } }),
      db.promotionalEntitlement.findMany({
        where: { customerAccountId: ctx.account.id },
        include: { promotion: { select: { name: true, code: true, description: true } } },
        orderBy: { grantedAt: "desc" },
        take: 100, // sweep round 3: every customer-facing list is bounded
      }),
      db.promotion.findMany({ where: { status: "ACTIVE", startsAt: { lte: now }, endsAt: { gte: now } } }),
    ]);

    const eligible = activePromotions.filter((p) => {
      const elig = JSON.parse(p.eligibilityJson || "{}") as { customerTypes?: string[]; areas?: string[] };
      if (elig.customerTypes?.length && customer && !elig.customerTypes.includes(customer.type)) return false;
      // Sweep round 3: a customer with NO area on file no longer passes area-
      // restricted promotions (the old `customer?.area &&` guard skipped the
      // check entirely — unknown location = ineligible).
      if (elig.areas?.length && !elig.areas.includes(customer?.area ?? "")) return false;
      return true;
    });

    return ok({
      // UI-UX 6.12: benefit, validity, conditions, redemption; promotional balances
      // are visually distinct from paid entitlements in the app
      myEntitlements: entitlements.map((e) => ({
        id: e.id, promotion: e.promotion?.name ?? "Promotion", description: e.promotion?.description ?? null,
        benefitType: e.entitlementType, dataMbGranted: e.dataMbGranted, dataMbUsed: e.dataMbUsed,
        status: e.status, grantedAt: e.grantedAt.toISOString(), expiresAt: e.expiresAt?.toISOString() ?? null,
        isPromotional: true,
      })),
      eligiblePromotions: eligible.map((p) => ({
        code: p.code, name: p.name, description: p.description,
        entitlementType: p.entitlementType, entitlement: JSON.parse(p.entitlementJson || "{}"),
        endsAt: p.endsAt.toISOString(),
        conditions: "Subject to the promotion terms and applicable FUP configuration (FR-FUP-015).",
      })),
    });
  });
}
