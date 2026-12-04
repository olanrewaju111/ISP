// GET /api/mobile/products — Buy Internet catalogue (UI-UX §6.6): category, plans,
// speed, allowance, validity, price, FUP disclosure (UI-UX 6.11: terms visible
// before purchase, FR-FUP-020).
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { SOCIAL_APPS, parseAppScope } from "@/lib/social-bundles";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const now = new Date();
    const products = await db.product.findMany({
      where: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      include: { fupPolicy: true },
      orderBy: { retailPrice: "asc" },
    });
    // Adversarial sweep: SOCIAL bundles are hotspot-customer products — showing
    // them in a RESIDENTIAL/SME/ENTERPRISE catalogue advertises a plan the buy
    // flow would always refuse (CATEGORY_MISMATCH). Filter by the caller's
    // customer type so the app only lists what that customer can actually buy.
    const customerType = ctx.account.customer.type;
    const visible = products.filter((p) => p.category !== "SOCIAL" || customerType === "HOTSPOT");
    return ok({
      categories: Array.from(new Set(visible.map((p) => p.category))),
      products: visible.map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        category: p.category,
        description: p.description,
        priceNaira: p.retailPrice / 100,
        currency: p.currency,
        validityDays: p.validityDays,
        validityHours: p.validityHours,
        speed: { downKbps: p.downloadKbps, upKbps: p.uploadKbps },
        allowanceMb: p.dataAllowanceMb, // null = unlimited subject to FUP
        serviceCategories: JSON.parse(p.serviceCategories || "[]") as string[],
        allowedLocations: JSON.parse(p.allowedLocations || "[]") as string[],
        isSocial: p.category === "SOCIAL",
        appScope: parseAppScope(p.appScopeJson).map((k) => SOCIAL_APPS[k].label),
        fup: p.fupPolicy
          ? {
              name: p.fupPolicy.name,
              measure: p.fupPolicy.measure,
              period: p.fupPolicy.period,
              thresholdMb: p.fupPolicy.thresholdMb,
              postSpeedKbps: p.fupPolicy.postSpeedKbps,
              postAction: p.fupPolicy.postAction,
              disclosure: `Fair usage applies: ${p.fupPolicy.thresholdMb >= 1024 ? `${(p.fupPolicy.thresholdMb / 1024).toFixed(0)}GB` : `${p.fupPolicy.thresholdMb}MB`} per ${p.fupPolicy.period.toLowerCase()} window; after the threshold the speed ${p.fupPolicy.postAction === "BLOCK" ? "is suspended" : `drops to ${(p.fupPolicy.postSpeedKbps ?? 0) / 1000}Mbps`} until reset.`,
            }
          : null,
      })),
    });
  });
}
