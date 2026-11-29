// GET /api/advertising/analytics — BRD §16 reporting: windowed impression/click
// aggregates per campaign + per-surface breakdown. Requires advertising.read.
// Privacy (BR-042): reads ONLY the anonymised event tables (AdImpression /
// AdClickEvent carry viewerHash pseudonyms, never customer/account data) and
// returns no subscriber identifiers.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { derivedSpendKobo } from "@/lib/advertising";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "advertising.read");
    const daysRaw = Number(new URL(req.url).searchParams.get("days") ?? "30");
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.floor(daysRaw), 1), 90) : 30;
    const since = new Date(Date.now() - days * 864e5);

    const campaigns = await db.advertisingCampaign.findMany({ include: { advertiser: { select: { name: true } }, placements: true } });

    const byCampaign = await Promise.all(campaigns.map(async (c) => {
      const [imp, clk] = await Promise.all([
        db.adImpression.count({ where: { campaignId: c.id, createdAt: { gte: since } } }),
        db.adClickEvent.count({ where: { campaignId: c.id, createdAt: { gte: since } } }),
      ]);
      const windowSpendKobo = await db.adClickEvent.aggregate({ where: { campaignId: c.id, createdAt: { gte: since } }, _sum: { revenueKobo: true } });
      const spendKobo = derivedSpendKobo(c, c.placements);
      const cpcWindowKobo = windowSpendKobo._sum.revenueKobo ?? 0;
      const cpmWindowKobo = Math.floor((imp * Math.max(0, c.cpmKobo ?? 0)) / 1000);
      return {
        campaignId: c.id, campaign: c.name, advertiser: c.advertiser.name, status: c.status,
        pricingModel: c.pricingModel,
        window: { days, impressions: imp, clicks: clk, ctr: imp ? +((clk / imp) * 100).toFixed(2) : 0, cpcRevenueKobo: cpcWindowKobo, windowSpendKobo: c.pricingModel === "CPC" ? cpcWindowKobo : cpmWindowKobo },
        lifetime: { spendKobo, budgetKobo: c.budgetKobo, budgetRemainingKobo: c.budgetKobo !== null ? Math.max(0, c.budgetKobo - spendKobo) : null, exhausted: c.budgetKobo !== null && spendKobo >= c.budgetKobo },
      };
    }));

    // per-surface breakdown over the window
    const surfaces = ["CAPTIVE_PORTAL", "CUSTOMER_APP", "SMS_FOOTER"] as const;
    const bySurface = await Promise.all(surfaces.map(async (s) => {
      const [imp, clk] = await Promise.all([
        db.adImpression.count({ where: { surface: s, createdAt: { gte: since } } }),
        db.adClickEvent.count({ where: { placement: { surface: s }, createdAt: { gte: since } } }),
      ]);
      return { surface: s, impressions: imp, clicks: clk, ctr: imp ? +((clk / imp) * 100).toFixed(2) : 0 };
    }));

    const totalImp = byCampaign.reduce((s, c) => s + c.window.impressions, 0);
    const totalClk = byCampaign.reduce((s, c) => s + c.window.clicks, 0);

    return ok({
      windowDays: days,
      totals: { impressions: totalImp, clicks: totalClk, ctr: totalImp ? +((totalClk / totalImp) * 100).toFixed(2) : 0 },
      bySurface,
      byCampaign,
      privacyNote: "counts derive from anonymised daily-rotating viewer hashes only — no customer identifiers are stored or returned (BR-042)",
    });
  });
}
