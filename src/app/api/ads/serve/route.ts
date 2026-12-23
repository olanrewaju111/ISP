// GET /api/ads/serve — CUSTOMER_APP ad slot (BR-042 Stage-8 closure).
// Customer-app ads are the privacy-sensitive surface, so serving requires:
//   1. an authenticated portal session (Bearer token or session cookie),
//   2. the account's EXPLICIT advertising consent (adConsent) — without it the
//      endpoint answers 200 { ad: null, reason: "CONSENT_REQUIRED" } and no
//      impression can ever be counted,
//   3. campaign targeting to match the viewer (customer type + active plan
//      categories).
// The endpoint never counts the impression itself — the client fetches the
// pixel, so ad-blocked viewers produce no billing events. No PII is returned
// beyond the creative content itself, and viewer identity never reaches the
// ad event tables (they store only the anonymised viewer hash).
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { enforceRateLimitStrict } from "@/lib/rate-limit";
import { parseTargeting, targetingMatches, withinEffectiveWindow, budgetAllowsNextEvent, hasCreativeText } from "@/lib/advertising";
import { platformCreativeUrlOrNull } from "@/lib/ad-serving";

export async function GET(req: NextRequest) {
  const response = await handle(async () => {
    const ctx = await requireCustomer(req);
    const now = new Date();
    await enforceRateLimitStrict(`ad-serve:${ctx.account.id}`, 30, 60_000);

    // 1) consent gate (BR-042: advertising must not compromise customer privacy)
    if (!ctx.account.adConsent) {
      return ok({ ad: null, reason: "CONSENT_REQUIRED" });
    }

    // 2) targeting context: customer type + categories of ACTIVE plan subscriptions
    const activeSubs = await db.subscription.findMany({
      where: { customerAccountId: ctx.account.id, status: "ACTIVE" },
      select: { product: { select: { category: true } } },
    });
    const viewerCtx = {
      customerType: ctx.account.customer.type,
      productCategories: activeSubs.map((s) => s.product.category),
    };

    // 3) candidate placements: servable CUSTOMER_APP placements matching targeting
    const placements = await db.advertisementPlacement.findMany({
      where: { surface: "CUSTOMER_APP", status: "ACTIVE" },
      include: {
        campaign: { include: { advertiser: { select: { status: true } }, placements: { select: { impressions: true, clicks: true } } } },
      },
    });
    const candidates = placements.filter((p) => {
      const c = p.campaign;
      if (c.status !== "LIVE") return false;
      if (c.advertiser.status !== "ACTIVE") return false;
      if (!withinEffectiveWindow(c.startsAt, c.endsAt, now)) return false;
      if (!budgetAllowsNextEvent(c, c.placements.map((x) => ({ impressions: x.impressions, clicks: x.clicks })), "IMPRESSION")) return false;
      // Honesty gate (2026-11-29): no creative text → no serve. The tile's
      // title falls back to the internal placement name, so a creative-less
      // row would render as a bare label instead of an advert — same rule as
      // the CAPTIVE_PORTAL slot and pickSmsFooter.
      if (!hasCreativeText(p.creativeTitle, p.creativeBody)) return false;
      return targetingMatches(parseTargeting(c.targetingJson), viewerCtx);
    });
    if (!candidates.length) return ok({ ad: null, reason: "NO_CAMPAIGN" });

    // 4) weighted rotation among candidates (weight 1..100)
    const totalWeight = candidates.reduce((s, p) => s + Math.max(1, Math.min(100, p.weight)), 0);
    let roll = Math.random() * totalWeight;
    let chosen = candidates[candidates.length - 1];
    for (const p of candidates) {
      roll -= Math.max(1, Math.min(100, p.weight));
      if (roll <= 0) { chosen = p; break; }
    }

    // Sweep round 3 + upload rail: creativeImageUrl is fetched by every
    // authenticated browser (<img src>). Allow (a) platform-hosted uploads
    // under /uploads/ads/ (same-origin, server-written) and (b) plain http(s)
    // URLs; strip everything else (rows written before the guard could carry
    // javascript:/data: or arbitrary schemes) so a poisoned creative can never
    // become a browser-side fetch from the portal.
    const imageUrl = platformCreativeUrlOrNull(chosen.creativeImageUrl);

    return ok({
      ad: {
        placementId: chosen.id,
        title: chosen.creativeTitle ?? chosen.name,
        body: chosen.creativeBody,
        imageUrl,
        impressionUrl: `/api/ads/${chosen.id}`,
        clickUrl: chosen.targetUrl ? `/api/ads/${chosen.id}/click` : null,
      },
      reason: "OK",
    });
  });
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}