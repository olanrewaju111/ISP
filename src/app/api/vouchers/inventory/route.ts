// GET /api/vouchers/inventory — sell-order (FIFO) in-stock feed for the
// Record Retail Sale pickers (FR-VCH-009), agent portal and staff alike.
//
// Why a dedicated endpoint instead of GET /api/vouchers:
//   1. The retail modal selects PRODUCT + QUANTITY, so it needs exact
//      per-product stock counts (`products[]`, uncapped groupBy) plus the
//      total — the paginated list endpoint can't provide either reliably.
//   2. `codes[]` is oldest-first = the exact order AGENT_SELL claims stock in,
//      across every product and batch (fixes the old "one voucher set" bug).
//   3. Codes are masked server-side (last 6 digits hidden, security) — the
//      full code exists only on the post-sale receipt.
import { NextRequest } from "next/server";
import { requireUser, assertPermission, handle, ok, ApiError, num } from "@/lib/api";
import { db } from "@/lib/db";
import { maskVoucherCode } from "@/lib/format";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser(req);
    const url = new URL(req.url);
    let agentId = url.searchParams.get("agentId") ?? "";
    if (user.role === "AGENT") {
      await assertPermission(user.role, "agent.portal");
      agentId = user.agentId ?? "none"; // FR-AGT-005: agents only ever see their own stock
    } else {
      await assertPermission(user.role, "vouchers.read");
      if (!agentId) throw new ApiError("VALIDATION", "agentId is required for staff inventory lookups");
    }
    const status = url.searchParams.get("status") ?? "PURCHASED";
    const take = Math.min(num(url.searchParams.get("pageSize"), 500), 1000);
    const where: Record<string, unknown> = { ownerAgentId: agentId };
    if (status !== "ALL") where.status = status;

    const [total, rows, groups] = await Promise.all([
      db.voucher.count({ where }),
      db.voucher.findMany({
        where,
        orderBy: { createdAt: "asc" }, // sell order = oldest first
        take,
        include: { product: { select: { name: true, code: true } } },
      }),
      // Exact per-product stock counts (uncapped) so the retail picker can
      // offer "product + quantity" options even when the code list is capped.
      db.voucher.groupBy({ by: ["productId"], _count: true, where: { ...where, ownerAgentId: agentId } }),
    ]);
    const productRows = groups.length
      ? await db.product.findMany({
          where: { id: { in: groups.map((g) => g.productId) } },
          select: { id: true, name: true, code: true, retailPrice: true, minRetailPrice: true, maxRetailPrice: true },
        })
      : [];
    const productMap = new Map(productRows.map((p) => [p.id, p]));
    const products = groups
      .map((g) => {
        const p = productMap.get(g.productId);
        // Stage 3 A2: bounds ride along so the sale dialog can hint the allowed
        // pricing window when the agent overrides the retail price.
        return p ? {
          productId: p.id, product: p.name, productCode: p.code, count: g._count, retailNaira: p.retailPrice / 100,
          minRetailNaira: p.minRetailPrice != null ? p.minRetailPrice / 100 : null,
          maxRetailNaira: p.maxRetailPrice != null ? p.maxRetailPrice / 100 : null,
        } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.product.localeCompare(b.product));
    return ok({
      total,
      returned: rows.length,
      products,
      codes: rows.map((v) => ({
        id: v.id,
        code: maskVoucherCode(v.code), // last 6 digits hidden — full code only on the sale receipt
        product: v.product.name,
        productCode: v.product.code,
        retailNaira: v.retailPrice / 100,
        createdAt: v.createdAt,
        expiresAt: v.expiresAt,
      })),
    });
  });
}
