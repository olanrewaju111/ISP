// GET /api/hotspot/plans — PUBLIC plan board for the captive portal (/hotspot).
// No session: this is the page unauthenticated hotspot visitors see.
//
// Security posture mirrors the catalogue hardening (adversarial sweep): only
// retail storefront fields are projected — price, speeds, validity, allowance.
// Wholesale prices, retail bounds and internal counters never leave the
// platform. The board lists exactly the plans codes are sold for (ACTIVE +
// wholesale-priced = the only products voucher batches can reference, BR-012),
// so a visitor is never shown a plan she cannot actually buy as a code.
//
// Walk-in promos (FR-PRO on the portal channel): ACTIVE walkin-channel
// promotions are projected as buyer-safe banner rows and folded into per-plan
// pricing (`promo` on a plan row = the best eligible discount for that plan).
// The price a plan row advertises is the price the purchase rail will charge —
// both come from the same server-authoritative discount math, so the board can
// never promise a checkout price the buyer won't get.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { planBoardRow } from "@/lib/hotspot";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import {
  isWalkinPromo, walkinConfigOf, evaluateWalkinEligibility,
  bestWalkinPromo, discountKoboFor, discountLabel, walkinPromoBoardRow,
} from "@/lib/walkin-promos";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await enforceRateLimit(`hotspot-plans:${clientIp(req)}`, 60, 60_000);
    // Hard cap (sweep round 3): the board is an unauthenticated public endpoint —
    // a runaway catalogue must not become an unbounded response.
    const products = await db.product.findMany({
      where: { status: "ACTIVE", wholesalePrice: { not: null }, retailPrice: { gt: 0 } },
      select: {
        code: true, name: true, category: true, retailPrice: true,
        downloadKbps: true, uploadKbps: true, dataAllowanceMb: true,
        validityDays: true, validityHours: true, billingCycle: true,
        appScopeJson: true,
      },
      orderBy: { retailPrice: "asc" },
      take: 100,
    });

    // Walk-in promos: window-filtered, then channel/plan/NAS evaluated here so
    // every advertised price is one the checkout will honour. NAS context is
    // optional (?nas=) — location-scoped promos only appear when the board
    // knows the location, keeping the banner consistent with checkout.
    const now = new Date();
    const nasParam = (req.nextUrl.searchParams.get("nas") ?? "").trim().slice(0, 60).toUpperCase() || null;
    const activePromos = await db.promotion.findMany({
      where: { status: "ACTIVE", startsAt: { lte: now }, endsAt: { gte: now } },
      select: {
        code: true, name: true, description: true, status: true, channelsJson: true,
        eligibilityJson: true, entitlementType: true, entitlementJson: true,
        discountType: true, discountValue: true,
        startsAt: true, endsAt: true,
      },
      take: 100,
      orderBy: { createdAt: "desc" },
    });
    const walkin = activePromos.filter((p) => isWalkinPromo(p.channelsJson));
    const bannerRows = walkin
      .filter((p) => evaluateWalkinEligibility(
        { status: p.status, startsAt: p.startsAt, endsAt: p.endsAt, channelsJson: p.channelsJson, config: walkinConfigOf(p.eligibilityJson) },
        { now, planCode: null, nasCode: nasParam, deviceIdentity: null },
      ).ok)
      .slice(0, 10)
      .map((p) => walkinPromoBoardRow(p));

    const plans = products.map((p) => {
      const row = planBoardRow(p);
      const best = bestWalkinPromo(walkin, p.code, p.retailPrice, now, nasParam);
      if (!best) return row;
      const discount = discountKoboFor(best, p.retailPrice);
      if (discount <= 0) return row;
      return {
        ...row,
        promo: {
          code: best.code,
          name: best.name,
          discountLabel: discountLabel(best) ?? "discounted",
          originalPriceNaira: +(p.retailPrice / 100).toFixed(2),
          priceNaira: +((p.retailPrice - discount) / 100).toFixed(2),
        },
      };
    });

    return ok({ plans, promos: bannerRows });
  });
}
