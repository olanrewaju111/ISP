// Agent sales report builder — HFX-ISP-RPT-001 chapter 3 (UI-UX §5.7 seven sections).
// All margins are EXACT per-unit snapshots (Voucher.wholesaleCost frozen at generation,
// FR-VCH-008) — no average-cost approximation. Buyer identity renders as the account
// number only (BR-041 data minimisation for a field role).
//
// Adversarial sweep (agent round) hardening:
//  - Purchase KPIs were computed from a take-50 transaction list: the 51st
//    wholesale purchase in the window silently vanished from
//    wholesalePurchasesNaira and deflated sell-through. Units now come from an
//    exact COUNT and the cost total from a bounded id-walk into a voucher
//    _sum aggregate — `purchases.truncated` discloses the (rare) cap honestly.
//  - `stock.rows` was one JSON row per unsold voucher — an agent holding 5,000
//    codes shipped megabytes per report load. Display rows are now risk-first
//    (soonest expiry / oldest stock first) and bounded (STOCK_ROW_CAP); totals
//    stay exact over the FULL unsold set and `stock.truncated` is disclosed.
//  - Unknown agent ids threw a bare Error → 500. Callers now get a 404.
//
// Deepening round (2026-11-27) — bounding the fetches themselves:
//  - The opener pulled the agent's LIFETIME voucher set (with product+batch
//    joins) on EVERY report load and filtered in JS. Everything the report
//    needs is now window-bounded: exact KPIs come from count/aggregate
//    queries, display tables from bounded take-N fetches, and the per-period
//    tables walk a lean {soldAt, status, price} window list.
//  - purchases.rows came from the mixed newest-100 transaction list, so a
//    sale-heavy window silently thinned the purchase table with no disclosure.
//    It now has its own bounded query and an honest truncated flag.
//  - Date-only `to` parsed as midnight UTC, so `lte: to` dropped the whole
//    end day; date-only bounds now anchor to Lagos days (parseAgentReportRange)
//    and the period buckets follow Lagos days too (lagosPeriodKeyOf).
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { maskVoucherCode } from "@/lib/format";
import { ageingBucket } from "./csv";
import { lagosPeriodKeyOf, orderStockRiskFirst, STOCK_ROW_CAP, type AgentGroupBy } from "@/lib/agent-params";
import { lagosMonthKey } from "@/lib/usage-monthly";

export type AgentReport = Awaited<ReturnType<typeof buildAgentReport>>;

// Purchases id-walk cap: the display table is 100 rows; 20k ids bound the
// _sum aggregate walk. Beyond that the truncated flag tells the truth.
// Exported for the KPI-parity probe (§34) — the exact-total assertability
// boundary for the wholesale-purchases reconciliation.
export const PURCHASE_ID_CAP = 20_000;
const DISPLAY_ROWS = 100;

export async function buildAgentReport(agentId: string, from: Date, to: Date, groupBy: AgentGroupBy = "day") {
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent) throw new ApiError("NOT_FOUND", "Agent not found", 404);

  const window = { gte: from, lte: to };

  // --- Exact KPI aggregates (never computed from a display cap) ---
  const soldCount = await db.voucher.count({ where: { ownerAgentId: agentId, soldAt: window } });
  const soldSums = await db.voucher.aggregate({
    where: { ownerAgentId: agentId, soldAt: window },
    _sum: { retailPrice: true, wholesaleCost: true },
  });
  const redeemedCount = await db.voucher.count({ where: { ownerAgentId: agentId, redeemedAt: window } });
  const purchaseWhere = { agentId, type: "PURCHASED_BY_AGENT", createdAt: window };
  const purchaseCount = await db.voucherTransaction.count({ where: purchaseWhere });
  // EXACT wholesale-purchase totals for the whole window. Ids-only walk keeps
  // the row lift small; the money sum happens inside the voucher table.
  const purchaseIdRows = await db.voucherTransaction.findMany({
    where: purchaseWhere,
    select: { voucherId: true },
    take: PURCHASE_ID_CAP,
  });
  const purchasesTruncated = purchaseCount > purchaseIdRows.length;
  const purchaseSum = purchaseIdRows.length
    ? await db.voucher.aggregate({ _sum: { wholesaleCost: true }, where: { id: { in: purchaseIdRows.map((r) => r.voucherId) } } })
    : null;
  const purchasesTotal = purchaseSum?._sum.wholesaleCost ?? 0;

  const unsoldWhere = { ownerAgentId: agentId, status: { in: ["AVAILABLE", "PURCHASED"] } };
  const unsoldAgg = await db.voucher.aggregate({ where: unsoldWhere, _count: { _all: true }, _sum: { wholesaleCost: true } });
  const unsoldCount = unsoldAgg._count._all;
  const unsoldCost = unsoldAgg._sum.wholesaleCost ?? 0;

  // --- Display tables (bounded take-N; honesty flags disclose the window) ---
  const [salesRowsV, purchaseRowsT] = await Promise.all([
    db.voucher.findMany({
      where: { ownerAgentId: agentId, soldAt: window },
      orderBy: { soldAt: "desc" },
      take: DISPLAY_ROWS,
      include: { product: { select: { name: true } }, batch: { select: { batchCode: true } } },
    }),
    // Own query, NOT the mixed newest-100 activity list: a sale-heavy window
    // used to thin the purchase table silently.
    db.voucherTransaction.findMany({
      where: purchaseWhere,
      orderBy: { createdAt: "desc" },
      take: DISPLAY_ROWS,
      include: { voucher: { include: { product: { select: { name: true } }, batch: { select: { batchCode: true } } } } },
    }),
  ]);
  const activityRows = await db.voucherTransaction.findMany({
    where: { agentId, createdAt: window },
    orderBy: { createdAt: "desc" },
    take: 30,
    include: { voucher: { include: { product: { select: { name: true } } } } },
  });

  // Stock display rows: risk-first (soonest expiry, then oldest) within the
  // cap. Two bounded fetches because SQLite sorts NULL expiry first on ASC
  // and risk-first wants no-expiry stock LAST.
  const expiringRows = await db.voucher.findMany({
    where: { ...unsoldWhere, expiresAt: { not: null } },
    orderBy: [{ expiresAt: "asc" }, { createdAt: "asc" }],
    take: STOCK_ROW_CAP,
    include: { product: { select: { name: true } }, batch: { select: { batchCode: true } } },
  });
  const stockRowsV = expiringRows.length < STOCK_ROW_CAP
    ? expiringRows.concat(
        await db.voucher.findMany({
          where: { ...unsoldWhere, expiresAt: null },
          orderBy: { createdAt: "asc" },
          take: STOCK_ROW_CAP - expiringRows.length,
          include: { product: { select: { name: true } }, batch: { select: { batchCode: true } } },
        }),
      )
    : expiringRows;

  // --- Lean window walk for the per-period tables (small scalar rows) ---
  const soldLean = await db.voucher.findMany({
    where: { ownerAgentId: agentId, soldAt: window },
    select: { soldAt: true, status: true, retailPrice: true, wholesaleCost: true },
  });

  // Buyer accounts only for the rows actually rendered (≤ DISPLAY_ROWS).
  const accountIds = [...new Set(salesRowsV.map((v) => v.soldToAccount).filter(Boolean))] as string[];
  const buyers = accountIds.length
    ? await db.customerAccount.findMany({ where: { id: { in: accountIds } }, select: { id: true, accountNumber: true } })
    : [];
  const buyerNoMap = new Map(buyers.map((b) => [b.id, b.accountNumber]));
  const buyerNo = (id: string | null) => (id ? buyerNoMap.get(id) ?? "Walk-in" : "Walk-in");

  // --- Sections (UI-UX 5.7) ---
  const purchases = purchaseRowsT.map((t) => ({
    date: t.createdAt.toISOString().slice(0, 16).replace("T", " "),
    batch: t.voucher.batch.batchCode,
    product: t.voucher.product.name,
    units: 1,
    unitCostNaira: t.voucher.wholesaleCost / 100,
    totalCostNaira: t.voucher.wholesaleCost / 100,
    reference: t.id.slice(-8).toUpperCase(),
  }));
  const purchasesRowsTruncated = purchaseCount > purchases.length;

  const sales = salesRowsV.map((v) => ({
    date: v.soldAt!.toISOString().slice(0, 16).replace("T", " "),
    code: maskVoucherCode(v.code),
    product: v.product.name,
    batch: v.batch.batchCode,
    retailNaira: v.retailPrice / 100,
    unitMarginNaira: (v.retailPrice - v.wholesaleCost) / 100,
    buyerAccount: buyerNo(v.soldToAccount),
  }));

  const stockRows = orderStockRiskFirst(
    stockRowsV.map((v) => ({
      batch: v.batch.batchCode,
      product: v.product.name,
      units: 1,
      unitCostNaira: v.wholesaleCost / 100,
      costAtRiskNaira: v.wholesaleCost / 100,
      expiresAt: v.expiresAt ? v.expiresAt.toISOString().slice(0, 10) : "—",
      ageing: ageingBucket(v.createdAt),
      expiryRisk: v.expiresAt ? v.expiresAt.getTime() - Date.now() < 30 * 864e5 : false,
      createdAt: v.createdAt.toISOString().slice(0, 10),
    })),
  )
    .slice(0, STOCK_ROW_CAP)
    .map(({ createdAt: _c, ...r }) => r);

  const bucket = (d: Date) => lagosPeriodKeyOf(d, groupBy);
  const redemptionMap = new Map<string, { sold: number; redeemed: number; expiredBeforeRedemption: number }>();
  const revenueMap = new Map<string, { units: number; gross: number }>();
  const marginMap = new Map<string, { units: number; cogs: number; margin: number }>();
  for (const v of soldLean) {
    if (!v.soldAt) continue; // window filter guarantees non-null; TS can't see it
    const k = bucket(v.soldAt);
    const r = redemptionMap.get(k) ?? { sold: 0, redeemed: 0, expiredBeforeRedemption: 0 };
    r.sold++;
    if (v.status === "REDEEMED") r.redeemed++;
    redemptionMap.set(k, r);
    const rev = revenueMap.get(k) ?? { units: 0, gross: 0 };
    rev.units++; rev.gross += v.retailPrice;
    revenueMap.set(k, rev);
    const m = marginMap.get(k) ?? { units: 0, cogs: 0, margin: 0 };
    m.units++; m.cogs += v.wholesaleCost; m.margin += v.retailPrice - v.wholesaleCost;
    marginMap.set(k, m);
  }
  const redemption = [...redemptionMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, r]) => ({
    period, soldUnits: r.sold, redeemedUnits: r.redeemed,
    redemptionRatePct: r.sold ? +((r.redeemed / r.sold) * 100).toFixed(1) : 0,
    unredeemedValid: r.sold - r.redeemed,
    expiredBeforeRedemption: r.expiredBeforeRedemption,
  }));
  const revenue = [...revenueMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, r]) => ({
    period, unitsSold: r.units, grossSalesNaira: r.gross / 100, refundsNaira: 0, netGrossNaira: r.gross / 100,
  }));
  const margin = [...marginMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([period, m]) => ({
    period, unitsSold: m.units, costOfGoodsNaira: m.cogs / 100, grossMarginNaira: m.margin / 100,
    marginPct: (m.margin + m.cogs) ? +((m.margin / (m.margin + m.cogs)) * 100).toFixed(1) : 0,
    marginPerUnitNaira: m.units ? +(m.margin / m.units / 100).toFixed(2) : 0,
  }));
  const transactions = activityRows.map((t) => ({
    at: t.createdAt.toISOString().slice(0, 16).replace("T", " "),
    type: t.type,
    code: maskVoucherCode(t.voucher.code),
    product: t.voucher.product.name,
    actor: t.actor, note: t.note,
  }));

  // Same Lagos month key the purchase guard writes into spendMonth (voucher.ts
  // agentPurchase) — a UTC key here made the self-report's remaining limit
  // disagree with what the next purchase would actually enforce at the boundary.
  const currentMonth = lagosMonthKey(new Date());
  const effectiveSpend = agent.spendMonth === currentMonth ? agent.monthlySpendKobo : 0;

  return {
    agent: { id: agent.id, code: agent.code, name: agent.businessName, region: agent.region, status: agent.status },
    kpis: {
      availableStock: unsoldCount,
      wholesalePurchasesNaira: purchasesTotal / 100,
      vouchersSold: soldCount,
      vouchersRedeemed: redeemedCount,
      grossSalesNaira: (soldSums._sum.retailPrice ?? 0) / 100,
      grossMarginNaira: ((soldSums._sum.retailPrice ?? 0) - (soldSums._sum.wholesaleCost ?? 0)) / 100,
      // Exact denominator: purchaseCount over the whole window, not the
      // capped display list (the old take-50 list deflated sell-through).
      sellThroughPct: purchaseCount ? +((soldCount / purchaseCount) * 100).toFixed(1) : 0,
      accountStatus: {
        status: agent.status,
        purchaseLimitNaira: agent.purchaseLimitKobo / 100,
        monthlySpendNaira: effectiveSpend / 100,
        remainingLimitNaira: Math.max(0, agent.purchaseLimitKobo - effectiveSpend) / 100,
      },
    },
    purchases: {
      rows: purchases,
      totals: { units: purchaseCount, totalCostNaira: purchasesTotal / 100 },
      truncated: purchasesTruncated || purchasesRowsTruncated,
    },
    sales: { rows: sales, totals: { units: soldCount, grossSalesNaira: (soldSums._sum.retailPrice ?? 0) / 100 }, truncated: soldCount > sales.length },
    stock: { rows: stockRows, totals: { units: unsoldCount, costAtRiskNaira: unsoldCost / 100 }, truncated: unsoldCount > stockRows.length },
    redemption,
    revenue,
    margin,
    transactions,
  };
}
