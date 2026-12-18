// Agent-manager league report builder — HFX-ISP-RPT-001 chapter 4.
// League table with exact per-unit margins, three exception views, commission accrual.
import { db } from "@/lib/db";
import { lagosMonthKey } from "@/lib/usage-monthly";

export type AgentsLeague = Awaited<ReturnType<typeof buildAgentsLeague>>;

export async function buildAgentsLeague(from: Date, to: Date, region?: string) {
  const agents = await db.agent.findMany({
    where: region ? { region } : undefined,
    orderBy: { code: "asc" },
  });
  if (agents.length === 0) {
    return { kpis: emptyKpis(), leagueTable: [], exceptions: { stuckStock: [], expiryExposure: [], inactiveSellers: [] }, commissionAccrual: [] };
  }
  const ids = agents.map((a) => a.id);
  // Purchase units per agent come from VoucherTransaction rows (type
  // PURCHASED_BY_AGENT, createdAt in window) — the same source buildAgentReport
  // and the finance §6.6 reconciliation use. Counting vouchers by
  // voucher.createdAt (batch GENERATION date) was wrong: a batch generated last
  // month and purchased this month inflated last month's purchasedInRange and
  // deflated this month's, silently corrupting sellThroughPct for every agent
  // whose stock was generated ahead of its purchase (probe §34 finding).
  const purchaseTxnCounts = await db.voucherTransaction.groupBy({
    by: ["agentId"],
    where: { agentId: { in: ids }, type: "PURCHASED_BY_AGENT", createdAt: { gte: from, lte: to } },
    _count: { _all: true },
  });
  const purchasedMap = new Map(purchaseTxnCounts.map((t) => [t.agentId, t._count._all]));
  const vouchers = await db.voucher.findMany({
    where: { ownerAgentId: { in: ids } },
    select: {
      id: true, ownerAgentId: true, wholesaleCost: true, retailPrice: true, status: true,
      soldAt: true, redeemedAt: true, createdAt: true, expiresAt: true,
    },
  });
  const windowMs = Math.max(1, to.getTime() - from.getTime());
  const prevFrom = new Date(from.getTime() - windowMs);
  const prevTo = from;
  // Same Lagos month key the purchase guard writes into spendMonth (voucher.ts
  // agentPurchase) — a UTC key made the league's remainingLimitNaira disagree
  // with the enforced limit at the month boundary.
  const currentMonth = lagosMonthKey(new Date());

  const rows = agents.map((a) => {
    const mine = vouchers.filter((v) => v.ownerAgentId === a.id);
    const soldInRange = mine.filter((v) => v.soldAt && v.soldAt >= from && v.soldAt <= to);
    // Purchase units = purchase transactions in window (see the query above).
    const purchasedInRange = purchasedMap.get(a.id) ?? 0;
    const redeemedInRange = mine.filter((v) => v.redeemedAt && v.redeemedAt >= from && v.redeemedAt <= to);
    const unsold = mine.filter((v) => v.status === "PURCHASED" || v.status === "AVAILABLE");
    const grossSales = soldInRange.reduce((s, v) => s + v.retailPrice, 0);
    const grossMargin = soldInRange.reduce((s, v) => s + (v.retailPrice - v.wholesaleCost), 0);
    const soldPrev = mine.filter((v) => v.soldAt && v.soldAt >= prevFrom && v.soldAt < prevTo).length;
    const trendPct = soldPrev > 0
      ? +(((soldInRange.length - soldPrev) / soldPrev) * 100).toFixed(1)
      : soldInRange.length > 0 ? 100 : 0;
    return {
      agentId: a.id, code: a.code, name: a.businessName, region: a.region, status: a.status,
      stockInHand: unsold.length,
      purchasedInRange,
      soldInRange: soldInRange.length,
      grossSalesNaira: grossSales / 100,
      grossMarginNaira: grossMargin / 100,
      marginPct: grossSales ? +((grossMargin / grossSales) * 100).toFixed(1) : 0,
      sellThroughPct: purchasedInRange ? +((soldInRange.length / purchasedInRange) * 100).toFixed(1) : 0,
      redemptionRatePct: soldInRange.length ? +((redeemedInRange.length / soldInRange.length) * 100).toFixed(1) : 0,
      stockAgeingRiskUnits: unsold.filter((v) => v.expiresAt && v.expiresAt.getTime() - Date.now() < 30 * 864e5).length,
      trendPct,
      commissionAccrualNaira: +((grossMargin * a.commissionRate) / 100).toFixed(2),
      remainingLimitNaira: Math.max(0, a.purchaseLimitKobo - (a.spendMonth === currentMonth ? a.monthlySpendKobo : 0)) / 100,
    };
  }).sort((x, y) => y.grossMarginNaira - x.grossMarginNaira);

  const totalStock = rows.reduce((s, r) => s + r.stockInHand, 0);
  const teamSold = rows.reduce((s, r) => s + r.soldInRange, 0);
  const teamPurchased = rows.reduce((s, r) => s + r.purchasedInRange, 0);
  const kpis = {
    agents: agents.length,
    stockInHand: totalStock,
    wholesalePurchasesNaira: rows.reduce((s, r) => s + r.purchasedInRange, 0) * 0, // replaced below with value
    unitsSold: teamSold,
    grossSalesNaira: rows.reduce((s, r) => s + r.grossSalesNaira, 0),
    grossMarginNaira: rows.reduce((s, r) => s + r.grossMarginNaira, 0),
    avgSellThroughPct: teamPurchased ? +((teamSold / teamPurchased) * 100).toFixed(1) : 0,
    health: {
      active: agents.filter((a) => a.status === "ACTIVE").length,
      pending: agents.filter((a) => a.status === "PENDING").length,
      suspended: agents.filter((a) => a.status === "SUSPENDED").length,
      terminated: agents.filter((a) => a.status === "TERMINATED").length,
    },
  };

  // Exact wholesale purchase value for the range (transactions in window — the
  // same rows the per-agent purchasedInRange counts above are derived from)
  const purchaseTxns = await db.voucherTransaction.findMany({
    where: { agentId: { in: ids }, type: "PURCHASED_BY_AGENT", createdAt: { gte: from, lte: to } },
    include: { voucher: { select: { wholesaleCost: true } } },
  });
  kpis.wholesalePurchasesNaira = purchaseTxns.reduce((s, t) => s + t.voucher.wholesaleCost, 0) / 100;

  // Exception views (§4.3)
  const fourteenDaysAgo = new Date(Date.now() - 14 * 864e5);
  const stuckStock = rows
    .filter((r) => r.stockInHand > 20 && r.soldInRange === 0 && mineNoSalesSince(ids, vouchers, fourteenDaysAgo).has(r.agentId))
    .map((r) => ({ agentId: r.agentId, agent: `${r.code} ${r.name}`, stockInHand: r.stockInHand, zeroSalesDays: 14 }));
  const expiryExposure = rows
    .filter((r) => r.stockAgeingRiskUnits > 0)
    .map((r) => {
      const cost = vouchers
        .filter((v) => v.ownerAgentId === r.agentId && (v.status === "PURCHASED" || v.status === "AVAILABLE") && v.expiresAt && v.expiresAt.getTime() - Date.now() < 30 * 864e5)
        .reduce((s, v) => s + v.wholesaleCost, 0);
      return { agentId: r.agentId, agent: `${r.code} ${r.name}`, units: r.stockAgeingRiskUnits, costAtRiskNaira: cost / 100 };
    });
  const inactiveSellers = rows
    .filter((r) => ["SUSPENDED", "TERMINATED"].includes(r.status) && r.stockInHand > 0)
    .map((r) => ({ agentId: r.agentId, agent: `${r.code} ${r.name}`, status: r.status, stockInHand: r.stockInHand }));

  const commissionAccrual = rows
    .filter((r) => r.commissionAccrualNaira > 0 || r.grossMarginNaira > 0)
    .map((r) => ({ agentId: r.agentId, agent: `${r.code} ${r.name}`, periodGrossMarginNaira: r.grossMarginNaira, commissionAccrualNaira: r.commissionAccrualNaira, note: "Accrual for review — not a payable until the settlement rail is approved (report §4.4)" }));

  return {
    kpis,
    leagueTable: rows,
    exceptions: { stuckStock, expiryExposure, inactiveSellers },
    commissionAccrual,
  };
}

function mineNoSalesSince(agentIds: string[], vouchers: { ownerAgentId: string | null; soldAt: Date | null }[], since: Date): Set<string> {
  const lastSale = new Map<string, Date>();
  for (const v of vouchers) {
    if (!v.ownerAgentId || !v.soldAt) continue;
    const cur = lastSale.get(v.ownerAgentId);
    if (!cur || v.soldAt > cur) lastSale.set(v.ownerAgentId, v.soldAt);
  }
  const stuck = new Set<string>();
  for (const id of agentIds) {
    const last = lastSale.get(id);
    if (!last || last < since) stuck.add(id);
  }
  return stuck;
}

function emptyKpis() {
  return {
    agents: 0, stockInHand: 0, wholesalePurchasesNaira: 0, unitsSold: 0, grossSalesNaira: 0,
    grossMarginNaira: 0, avgSellThroughPct: 0,
    health: { active: 0, pending: 0, suspended: 0, terminated: 0 },
  };
}
