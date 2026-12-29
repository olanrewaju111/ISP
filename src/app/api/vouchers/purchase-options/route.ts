// GET /api/vouchers/purchase-options — wholesale-purchasable plan options for
// the "Buy wholesale stock" rail (BR-012, FR-AGT-005).
//
// Why this endpoint exists: the general /api/products catalogue intentionally
// hides wholesale prices from the AGENT role (adversarial sweep — agents browse
// retail storefront data only, never wholesale margins or internal counters).
// The purchase dialog used to filter that catalogue by wholesale price, so every
// agent saw an always-empty "Select product" list. This endpoint returns the
// purchase-relevant projection only — ACTIVE plans that agentPurchase() would
// accept — so the catalogue hardening and the wholesale rail no longer collide.
// Authorization mirrors AGENT_PURCHASE: agents buy for themselves (BR-016);
// staff may purchase on an agent's behalf only with agents.write.
import { NextRequest } from "next/server";
import { requireUser, assertPermission, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { purchaseOptions } from "@/lib/voucher";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    if (user.role === "AGENT") await assertPermission(user.role, "agent.portal");
    else await assertPermission(user.role, "agents.write");
    const products = await db.product.findMany({
      where: { status: "ACTIVE", wholesalePrice: { not: null } },
      select: {
        id: true, code: true, name: true, category: true,
        retailPrice: true, wholesalePrice: true,
        minRetailPrice: true, maxRetailPrice: true,
      },
      orderBy: { retailPrice: "desc" },
    });
    return ok({ products: purchaseOptions(products) });
  });
}
