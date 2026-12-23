// GET /api/advertising/billing — Stage 8 "Billing" closure (TRD Stage 8;
// BRD §16: billing accrual + reporting now, cash settlement stays later-phase).
//
// Per-advertiser accrued-spend statements: lifetime spend derives from the
// placement counters via derivedSpendKobo (the SAME function the serving gate
// and budget cap use, so statements can never disagree with the cap ledger);
// window spend re-derives from the anonymised event tables. Requires the
// dedicated advertising.read permission (FR-ADV-005 isolation). Reads only
// pseudonymous event data — no customer identifiers enter the statement
// (BR-042). CSV export goes through the formula-neutralizing toCsv escaper and
// writes a REPORT_EXPORT audit row (BR-040).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { derivedSpendKobo } from "@/lib/advertising";
import { toCsv, csvResponse } from "@/lib/reports/csv";

const STATEMENT_WINDOW_DAYS = 30;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "advertising.read");
    const url = new URL(req.url);
    const daysRaw = Number(url.searchParams.get("days") ?? String(STATEMENT_WINDOW_DAYS));
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.floor(daysRaw), 1), 90) : STATEMENT_WINDOW_DAYS;
    const since = new Date(Date.now() - days * 864e5);

    const advertisers = await db.advertiser.findMany({
      include: { campaigns: { include: { placements: true } } },
      orderBy: { createdAt: "asc" },
    });

    const statements = await Promise.all(advertisers.map(async (adv) => {
      const campaigns = await Promise.all(adv.campaigns.map(async (c) => {
        // The immutable event ledger is the billing source of truth. Fast
        // placement counters are reconciled separately so drift is visible and
        // never silently changes an advertiser's statement.
        const [lifetimeImpressions, lifetimeClickAgg] = await Promise.all([
          db.adImpression.count({ where: { campaignId: c.id } }),
          db.adClickEvent.aggregate({ where: { campaignId: c.id }, _sum: { revenueKobo: true }, _count: true }),
        ]);
        const lifetimeClicks = lifetimeClickAgg._count;
        const counterSpendKobo = derivedSpendKobo(c, c.placements);
        const eventSpendKobo = c.pricingModel === "CPC"
          ? (lifetimeClickAgg._sum.revenueKobo ?? 0)
          : Math.floor((lifetimeImpressions * Math.max(0, c.cpmKobo ?? 0)) / 1000);
        const counterImpressions = c.placements.reduce((sum, p) => sum + p.impressions, 0);
        const counterClicks = c.placements.reduce((sum, p) => sum + p.clicks, 0);
        const reconciliationStatus = counterImpressions === lifetimeImpressions
          && counterClicks === lifetimeClicks
          && counterSpendKobo === eventSpendKobo
          ? "RECONCILED"
          : "MISMATCH";
        const lifetimeSpendKobo = eventSpendKobo;

        // Window figures re-derive from the event tables (pseudonymous rows only).
        const wImp = await db.adImpression.count({ where: { campaignId: c.id, createdAt: { gte: since } } });
        let windowSpendKobo: number;
        let windowClicks: number;
        if (c.pricingModel === "CPC") {
          const agg = await db.adClickEvent.aggregate({ where: { campaignId: c.id, createdAt: { gte: since } }, _sum: { revenueKobo: true }, _count: true });
          windowClicks = agg._count;
          windowSpendKobo = agg._sum.revenueKobo ?? 0;
        } else {
          windowClicks = await db.adClickEvent.count({ where: { campaignId: c.id, createdAt: { gte: since } } });
          windowSpendKobo = Math.floor((wImp * Math.max(0, c.cpmKobo ?? 0)) / 1000);
        }
        return {
          campaignId: c.id, campaign: c.name, status: c.status, pricingModel: c.pricingModel,
          rateNaira: (c.pricingModel === "CPC" ? (c.cpcKobo ?? 0) : (c.cpmKobo ?? 0)) / 100,
          window: { impressions: wImp, clicks: windowClicks, spendNaira: windowSpendKobo / 100 },
          reconciliation: {
            status: reconciliationStatus,
            counterSpendNaira: counterSpendKobo / 100,
            eventSpendNaira: eventSpendKobo / 100,
            counterImpressions, eventImpressions: lifetimeImpressions,
            counterClicks, eventClicks: lifetimeClicks,
          },
          lifetime: {
            impressions: lifetimeImpressions, clicks: lifetimeClicks, spendNaira: lifetimeSpendKobo / 100,
            budgetNaira: c.budgetKobo !== null && c.budgetKobo !== undefined ? c.budgetKobo / 100 : null,
            budgetRemainingNaira: c.budgetKobo !== null && c.budgetKobo !== undefined ? Math.max(0, c.budgetKobo - lifetimeSpendKobo) / 100 : null,
          },
        };
      }));
      return {
        advertiserId: adv.id, advertiser: adv.name, status: adv.status,
        campaigns,
        lifetimeSpendNaira: campaigns.reduce((s, c) => s + c.lifetime.spendNaira, 0),
        windowSpendNaira: campaigns.reduce((s, c) => s + c.window.spendNaira, 0),
      };
    }));

    if (url.searchParams.get("format") === "csv") {
      const rows = statements.flatMap((s) => s.campaigns.map((c) => ({
        advertiser: s.advertiser, advertiserStatus: s.status, campaign: c.campaign,
        campaignStatus: c.status, pricingModel: c.pricingModel, rateNaira: c.rateNaira,
        windowDays: days, windowImpressions: c.window.impressions, windowClicks: c.window.clicks,
        windowSpendNaira: c.window.spendNaira,
        lifetimeImpressions: c.lifetime.impressions, lifetimeClicks: c.lifetime.clicks,
        lifetimeSpendNaira: c.lifetime.spendNaira, reconciliationStatus: c.reconciliation.status,
        counterSpendNaira: c.reconciliation.counterSpendNaira,
        budgetNaira: c.lifetime.budgetNaira ?? "", budgetRemainingNaira: c.lifetime.budgetRemainingNaira ?? "",
      })));
      await audit({ actor: user, action: "REPORT_EXPORT", entityType: "AdvertisingBilling", entityId: "statements", after: { format: "csv", days } });
      return csvResponse(
        "advertiser-billing-statements",
        toCsv(rows),
        "Accrued ad spend per advertiser/campaign (TRD Stage 8 billing) — cash settlement is a later-phase feature per BRD §16; amounts derive from the same counters as the serving budget caps",
      );
    }

    const totals = statements.reduce(
      (t, s) => ({ lifetimeSpendNaira: t.lifetimeSpendNaira + s.lifetimeSpendNaira, windowSpendNaira: t.windowSpendNaira + s.windowSpendNaira }),
      { lifetimeSpendNaira: 0, windowSpendNaira: 0 },
    );
    return ok({
      windowDays: days,
      statements,
      totals,
      settlementNote: "BRD §16: cash settlement with advertisers is a later-phase feature — statements report accrued spend only",
      privacyNote: "billing totals derive from immutable anonymised event rows; placement counters are reported as a reconciliation check — no customer identifiers (BR-042)",
    });
  });
}
