// GET /api/hotspot/plans — PUBLIC plan board for the captive portal (/hotspot).
// No session: this is the page unauthenticated hotspot visitors see.
//
// Security posture mirrors the catalogue hardening (adversarial sweep): only
// retail storefront fields are projected — price, speeds, validity, allowance.
// Wholesale prices, retail bounds and internal counters never leave the
// platform. The board lists exactly the plans codes are sold for (ACTIVE +
// wholesale-priced = the only products voucher batches can reference, BR-012),
// so a visitor is never shown a plan she cannot actually buy as a code.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { planBoardRow } from "@/lib/hotspot";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";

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
    return ok({ plans: products.map(planBoardRow) });
  });
}
