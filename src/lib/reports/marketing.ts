// Marketing sales report builder — HFX-ISP-RPT-001 chapter 5.
// Aggregate-only: no customer-identifying row leaves this module (BR-041).
import { db } from "@/lib/db";

export type MarketingReport = Awaited<ReturnType<typeof buildMarketingReport>>;

export async function buildMarketingReport(from: Date, to: Date, filters?: { source?: string; category?: string; area?: string }) {
  const subWhere: Record<string, unknown> = { purchaseTime: { gte: from, lte: to } };
  if (filters?.source) subWhere.source = filters.source;

  const subs = await db.subscription.findMany({
    where: subWhere,
    include: { product: { select: { name: true, code: true, category: true, retailPrice: true } }, account: { include: { customer: { select: { area: true } } } } },
  });
  const filtered = subs.filter((s) => {
    if (filters?.category && s.product.category !== filters.category) return false;
    if (filters?.area && s.account.customer.area !== filters.area) return false;
    return true;
  });

  const paid = filtered.filter((s) => ["WALLET", "PAYMENT", "VOUCHER"].includes(s.source));
  const revenue = paid.reduce((s, x) => s + x.priceAtPurchase, 0);

  // Product / channel / geography mixes
  const byProduct = new Map<string, { name: string; category: string; units: number; revenueNaira: number }>();
  const byChannel = new Map<string, { units: number; revenueNaira: number }>();
  const byGeo = new Map<string, { units: number; revenueNaira: number }>();
  for (const s of filtered) {
    const p = byProduct.get(s.productId) ?? { name: s.product.name, category: s.product.category, units: 0, revenueNaira: 0 };
    p.units++; p.revenueNaira += (s.priceAtPurchase / 100);
    byProduct.set(s.productId, p);
    const c = byChannel.get(s.source) ?? { units: 0, revenueNaira: 0 };
    c.units++; c.revenueNaira += s.priceAtPurchase / 100;
    byChannel.set(s.source, c);
    const area = s.account.customer.area ?? "Unassigned";
    const g = byGeo.get(area) ?? { units: 0, revenueNaira: 0 };
    g.units++; g.revenueNaira += s.priceAtPurchase / 100;
    byGeo.set(area, g);
  }

  // Promotions roll-up (§5.4) — volume metrics, never money contamination
  const promotions = await db.promotion.findMany({ where: { createdAt: { lte: to } }, include: { entitlements: true } });
  const promoRows = promotions.map((p) => {
    const granted = p.entitlements.filter((e) => e.grantedAt >= from && e.grantedAt <= to);
    const consumed = granted.filter((e) => e.dataMbUsed > 0);
    const promoDataUsed = granted.reduce((s, e) => s + e.dataMbUsed, 0);
    const listPrice = p.entitlementType === "DATA" ? 5500 : 5500; // directional estimate, list retail anchor
    return {
      code: p.code, name: p.name, status: p.status,
      window: `${p.startsAt.toISOString().slice(0, 10)} → ${p.endsAt.toISOString().slice(0, 10)}`,
      entitlementsGranted: granted.length,
      uniqueCustomers: new Set(granted.map((e) => e.customerAccountId)).size,
      redemptionRatePct: granted.length ? +((consumed.length / granted.length) * 100).toFixed(1) : 0,
      promoDataConsumedGb: +(promoDataUsed / 1024).toFixed(2),
      estimatedForegoneRevenueNaira: granted.length * (listPrice / 100),
      estimateNote: "Directional (list-price anchor) — never nets against real revenue (BR-019)",
    };
  }).filter((p) => p.entitlementsGranted > 0 || p.status === "ACTIVE");

  // Acquisition funnel (§5.5)
  const accountsCreated = await db.customerAccount.findMany({
    where: { createdAt: { gte: from, lte: to } },
    include: { wallet: { include: { ledger: true } }, subscriptions: true, customer: { select: { createdAt: true } } },
  });
  const funded = accountsCreated.filter((a) => (a.wallet?.ledger ?? []).some((l) => l.type === "FUNDING")).length;
  const firstPurchase = accountsCreated.filter((a) => a.subscriptions.length > 0).length;
  const funnel = {
    created: accountsCreated.length,
    funded: funded,
    firstPurchase: firstPurchase,
    fundedConversionPct: accountsCreated.length ? +((funded / accountsCreated.length) * 100).toFixed(1) : 0,
    purchaseConversionPct: accountsCreated.length ? +((firstPurchase / accountsCreated.length) * 100).toFixed(1) : 0,
  };

  // Retention: renewal rate of expiring subscriptions in window
  const expiring = await db.subscription.findMany({
    where: { status: { in: ["EXPIRED", "ACTIVE"] }, expiryTime: { gte: from, lte: to } },
    select: { status: true, lastRenewalAt: true, autoRenew: true, expiryTime: true },
  });
  const expiredInWindow = expiring.filter((s) => s.status === "EXPIRED");
  const renewedAfterExpiry = expiredInWindow.filter((s) => s.lastRenewalAt && s.lastRenewalAt >= s.expiryTime!).length;
  const activeAutoRenew = await db.subscription.count({ where: { status: "ACTIVE", autoRenew: true } });
  const activeTotal = await db.subscription.count({ where: { status: "ACTIVE" } });

  // 12-month revenue/units trend
  const trendFrom = new Date(Date.now() - 365 * 864e5);
  const trendSubs = await db.subscription.findMany({
    where: { purchaseTime: { gte: trendFrom }, source: { in: ["WALLET", "PAYMENT", "VOUCHER"] } },
    select: { purchaseTime: true, priceAtPurchase: true },
  });
  const trendMap = new Map<string, { units: number; revenueNaira: number }>();
  for (const s of trendSubs) {
    const k = `${s.purchaseTime.getUTCFullYear()}-${String(s.purchaseTime.getUTCMonth() + 1).padStart(2, "0")}`;
    const t = trendMap.get(k) ?? { units: 0, revenueNaira: 0 };
    t.units++; t.revenueNaira += s.priceAtPurchase / 100;
    trendMap.set(k, t);
  }

  return {
    kpis: {
      revenueNaira: revenue / 100,
      unitsSold: paid.length,
      unitsFree: filtered.length - paid.length,
      newCustomers: accountsCreated.length,
      activePromotions: promotions.filter((p) => p.status === "ACTIVE").length,
      promoAllocationsGranted: promoRows.reduce((s, p) => s + p.entitlementsGranted, 0),
      promoRedemptionRatePct: promoRows.length
        ? +(promoRows.reduce((s, p) => s + p.redemptionRatePct, 0) / promoRows.length).toFixed(1) : 0,
      autoRenewPenetrationPct: activeTotal ? +((activeAutoRenew / activeTotal) * 100).toFixed(1) : 0,
      churnIndicator: expiredInWindow.filter((s) => !s.lastRenewalAt || s.lastRenewalAt < s.expiryTime!).length,
    },
    revenueByProduct: [...byProduct.values()].sort((a, b) => b.revenueNaira - a.revenueNaira),
    channelMix: [...byChannel.entries()].map(([source, v]) => ({ source, ...v })).sort((a, b) => b.revenueNaira - a.revenueNaira),
    geoMix: [...byGeo.entries()].map(([area, v]) => ({ area, ...v })).sort((a, b) => b.revenueNaira - a.revenueNaira),
    promotions: promoRows,
    funnel,
    retention: {
      expiringInWindow: expiring.length,
      renewedAfterExpiry,
      renewalRatePct: expiredInWindow.length ? +((renewedAfterExpiry / expiredInWindow.length) * 100).toFixed(1) : 0,
      expiredNoRenewal: expiredInWindow.length - renewedAfterExpiry,
    },
    trend: [...trendMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, ...v })),
  };
}
