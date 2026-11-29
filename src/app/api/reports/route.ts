// GET /api/reports — FR-USG-001..008 aggregated reports
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "reports.view");
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

    const usageByProduct = await db.subscription.groupBy({
      by: ["productId"], _sum: { dataUsedMb: true, downloadUsedMb: true, uploadUsedMb: true, promoDataUsedMb: true },
      where: { status: { in: ["ACTIVE", "EXPIRED", "SUSPENDED"] } },
    });
    const products = await db.product.findMany({ select: { id: true, name: true, code: true, category: true, retailPrice: true } });
    const usageByArea = await db.customer.groupBy({
      by: ["area"], _count: true,
      where: { type: { in: ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY"] } },
    });
    const revenueByType = await db.walletLedger.groupBy({
      by: ["type"], _sum: { amount: true },
      where: { direction: "DEBIT", createdAt: { gte: monthStart } },
    });
    const fundingByMonthRaw = await db.walletLedger.findMany({
      where: { direction: "CREDIT", type: "FUNDING", createdAt: { gte: new Date(Date.now() - 180 * 864e5) } },
      select: { amount: true, createdAt: true },
    });
    const fundingByMonth: Record<string, number> = {};
    for (const l of fundingByMonthRaw) {
      const key = l.createdAt.toISOString().slice(0, 7);
      fundingByMonth[key] = (fundingByMonth[key] ?? 0) + l.amount;
    }
    const agentMargin = await db.voucher.groupBy({
      by: ["ownerAgentId"], _count: true,
      where: { status: { in: ["PURCHASED", "SOLD", "REDEEMED"] } },
    });
    const agents = await db.agent.findMany({ select: { id: true, businessName: true, code: true } });
    const voucherWholesale = await db.voucher.findMany({
      where: { status: { in: ["PURCHASED", "SOLD", "REDEEMED"] }, ownerAgentId: { not: null } },
      select: { wholesaleCost: true, retailPrice: true, ownerAgentId: true, status: true },
      take: 50_000, // sweep round 3: the margin walk is bounded — a runaway
      // inventory table no longer loads unbounded rows into JS
    });
    const marginByAgent: Record<string, { units: number; costNaira: number; retailNaira: number; sold: number }> = {};
    for (const v of voucherWholesale) {
      const key = v.ownerAgentId!;
      marginByAgent[key] ??= { units: 0, costNaira: 0, retailNaira: 0, sold: 0 };
      marginByAgent[key].units++;
      marginByAgent[key].costNaira += v.wholesaleCost / 100;
      marginByAgent[key].retailNaira += (v.status === "SOLD" || v.status === "REDEEMED") ? v.retailPrice / 100 : 0;
      if (v.status === "SOLD" || v.status === "REDEEMED") marginByAgent[key].sold++;
    }
    const subsByStatus = await db.subscription.groupBy({ by: ["status"], _count: true });
    const subsBySource = await db.subscription.groupBy({ by: ["source"], _count: true });
    const payByStatus = await db.payment.groupBy({ by: ["status"], _count: true, _sum: { amount: true } });

    return ok({
      usageByProduct: usageByProduct.map((u) => {
        const p = products.find((x) => x.id === u.productId);
        return {
          product: p?.name ?? "Unknown", code: p?.code, category: p?.category,
          usedGb: +((u._sum.dataUsedMb ?? 0) / 1024).toFixed(1),
          downGb: +((u._sum.downloadUsedMb ?? 0) / 1024).toFixed(1),
          upGb: +((u._sum.uploadUsedMb ?? 0) / 1024).toFixed(1),
          promoGb: +((u._sum.promoDataUsedMb ?? 0) / 1024).toFixed(2),
          retailNaira: p ? p.retailPrice / 100 : 0,
        };
      }).sort((a, b) => b.usedGb - a.usedGb),
      customersByArea: usageByArea.map((a) => ({ area: a.area ?? "Unassigned", customers: a._count })).sort((a, b) => b.customers - a.customers),
      revenueByTypeMonth: revenueByType.map((r) => ({ type: r.type, naira: (r._sum.amount ?? 0) / 100 })),
      fundingByMonth: Object.entries(fundingByMonth).map(([month, kobo]) => ({ month, naira: kobo / 100 })).sort((a, b) => a.month.localeCompare(b.month)),
      agentMargins: agents.map((a) => ({
        agent: a.businessName, code: a.code,
        units: marginByAgent[a.id]?.units ?? 0, sold: marginByAgent[a.id]?.sold ?? 0,
        costNaira: marginByAgent[a.id]?.costNaira ?? 0,
        retailNaira: marginByAgent[a.id]?.retailNaira ?? 0,
        marginNaira: (marginByAgent[a.id]?.retailNaira ?? 0) - (marginByAgent[a.id]?.units ? marginByAgent[a.id].sold * (marginByAgent[a.id].costNaira / (marginByAgent[a.id].units || 1)) : 0),
      })),
      subsByStatus: Object.fromEntries(subsByStatus.map((s) => [s.status, s._count])),
      subsBySource: Object.fromEntries(subsBySource.map((s) => [s.source, s._count])),
      payByStatus: Object.fromEntries(payByStatus.map((p) => [p.status, { count: p._count, naira: (p._sum.amount ?? 0) / 100 }])),
    });
  });
}
