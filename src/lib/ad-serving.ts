// Ad-serving gates (BR-042 Stage-8 closure) — shared by the public pixel/click
// endpoints and the consent-gated customer-app serve endpoint.
//
// A placement is SERVABLE only when every gate passes:
//   placement ACTIVE · campaign LIVE · advertiser ACTIVE ·
//   effective window (FR-ADV-002) · budget headroom for the next event.
// Budget exhaustion and window expiry never 4xx/5xx the public endpoints —
// they simply stop counting, so a dead campaign degrades to a silent pixel.
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { viewerHashOf, withinEffectiveWindow, budgetAllowsNextEvent, sanitizeCreativeText, hasCreativeText } from "@/lib/advertising";

export type ServablePlacement = Awaited<ReturnType<typeof getServable>>;

type BillablePlacement = Prisma.AdvertisementPlacementGetPayload<{
  include: {
    campaign: {
      include: {
        advertiser: { select: { status: true } };
        placements: { select: { impressions: true; clicks: true } };
      };
    };
  };
}>;
type BillableCampaign = BillablePlacement["campaign"];

export async function getServable(placementId: string, now: Date, eventType: "IMPRESSION" | "CLICK") {
  const placement = await db.advertisementPlacement.findUnique({
    where: { id: placementId },
    include: { campaign: { include: { advertiser: { select: { status: true } }, placements: { select: { impressions: true, clicks: true } } } } },
  });
  if (!placement) return null;
  if (placement.status !== "ACTIVE") return null;
  const campaign = placement.campaign;
  if (campaign.status !== "LIVE") return null;
  if (campaign.advertiser.status !== "ACTIVE") return null;
  if (!withinEffectiveWindow(campaign.startsAt, campaign.endsAt, now)) return null;
  const spendInputs = campaign.placements.map((p) => ({ impressions: p.impressions, clicks: p.clicks }));
  if (!budgetAllowsNextEvent(campaign, spendInputs, eventType)) return null;
  return { placement, campaign };
}

export function viewerHash(ip: string, now: Date): string {
  return viewerHashOf(ip, now);
}

/**
 * Serialize billable events on the campaign row. The earlier getServable()
 * check is only an inexpensive preflight: it is inherently stale under load.
 * Every writer takes the same PostgreSQL row lock, reloads current lifecycle,
 * window and aggregate counters, checks the next event against the budget,
 * then commits the counter and immutable event row in one transaction.
 *
 * READ COMMITTED is intentional: after waiting for the row lock, the following
 * SELECT sees the previous writer's committed counters. Do not replace this
 * with a read-then-update transaction without the campaign lock.
 */
async function withBillableCampaignLock<T>(
  campaignId: string,
  placementId: string,
  now: Date,
  eventType: "IMPRESSION" | "CLICK",
  write: (tx: Prisma.TransactionClient, placement: BillablePlacement, campaign: BillableCampaign) => Promise<T>,
): Promise<T | null> {
  return db.$transaction(async (tx) => {
    const databaseUrl = process.env.DATABASE_URL ?? "";
    if (/^postgres(?:ql)?:/i.test(databaseUrl)) {
      // Serialize billable events per campaign, but use shared locks for
      // advertiser and placement state so unrelated campaigns/placements do
      // not become a single throughput bottleneck. Lifecycle UPDATEs wait for
      // these shared locks; concurrent event writers can hold them together.
      const campaignLock = await tx.$queryRaw<Array<{ id: string; advertiserId: string }>>`SELECT "id", "advertiserId" FROM "AdvertisingCampaign" WHERE "id" = ${campaignId} FOR UPDATE`;
      if (!campaignLock.length) return null;
      const advertiserLock = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Advertiser" WHERE "id" = ${campaignLock[0].advertiserId} FOR SHARE`;
      if (!advertiserLock.length) return null;
      const placementLock = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "AdvertisementPlacement" WHERE "id" = ${placementId} AND "campaignId" = ${campaignId} FOR SHARE`;
      if (!placementLock.length) return null;
    } else {
      // Development SQLite has no SELECT ... FOR UPDATE. A no-op write is
      // deliberately the first statement so SQLite obtains its write lock
      // before any transaction reads counters. This is a dev/test fallback;
      // production uses the PostgreSQL row-lock path above.
      const campaignLock = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${campaignId}`;
      if (campaignLock === 0) return null;
      const campaignRef = await tx.advertisingCampaign.findUnique({
        where: { id: campaignId },
        select: { advertiserId: true },
      });
      if (!campaignRef) return null;
      const advertiserLock = await tx.$executeRaw`UPDATE "Advertiser" SET "name" = "name" WHERE "id" = ${campaignRef.advertiserId}`;
      if (advertiserLock === 0) return null;
      const placementLock = await tx.$executeRaw`UPDATE "AdvertisementPlacement" SET "name" = "name" WHERE "id" = ${placementId} AND "campaignId" = ${campaignId}`;
      if (placementLock === 0) return null;
    }

    const placement = await tx.advertisementPlacement.findUnique({
      where: { id: placementId },
      include: {
        campaign: {
          include: {
            advertiser: { select: { status: true } },
            placements: { select: { impressions: true, clicks: true } },
          },
        },
      },
    });
    if (!placement || placement.campaignId !== campaignId || placement.status !== "ACTIVE") return null;

    const campaign = placement.campaign;
    if (campaign.status !== "LIVE" || campaign.advertiser.status !== "ACTIVE") return null;
    if (!withinEffectiveWindow(campaign.startsAt, campaign.endsAt, now)) return null;
    const totals = campaign.placements.map((p) => ({
      impressions: p.impressions,
      clicks: p.clicks,
    }));
    if (!budgetAllowsNextEvent(campaign, totals, eventType)) return null;

    return write(tx, placement, campaign);
  });
}

/** Returns true only when the event was atomically accepted and accounted. */
export async function recordImpression(
  placementId: string,
  campaignId: string,
  surface: string,
  ip: string,
  now: Date,
  consentGranted = false,
): Promise<boolean> {
  const vh = viewerHash(ip, now);
  const accepted = await withBillableCampaignLock(campaignId, placementId, now, "IMPRESSION", async (tx, placement) => {
    if (placement.surface !== surface) return false;
    if ((placement.surface === "CUSTOMER_APP" || placement.surface === "SMS_FOOTER") && !consentGranted) return false;
    await tx.advertisementPlacement.update({
      where: { id: placementId },
      data: { impressions: { increment: 1 } },
    });
    await tx.adImpression.create({
      data: { placementId, campaignId, surface: placement.surface, viewerHash: vh, createdAt: now },
    });
    return true;
  });
  return accepted === true;
}

/**
 * Returns true only when the click is accepted. Revenue is derived from the
 * locked campaign row, never trusted from a stale caller-supplied amount.
 * The optional legacy argument is intentionally ignored for compatibility
 * with older callers until all deployed consumers are upgraded.
 */
export async function recordClick(
  placementId: string,
  campaignId: string,
  ip: string,
  now: Date,
  _legacyRevenueKobo?: number,
  consentGranted = false,
): Promise<boolean> {
  const vh = viewerHash(ip, now);
  const accepted = await withBillableCampaignLock(campaignId, placementId, now, "CLICK", async (tx, placement, campaign) => {
    // A click is billable only when the reviewed placement has a destination.
    // This check is repeated under the placement lock, so a removed target
    // cannot be raced by a stale preflight request.
    if (!placement.targetUrl?.trim()) return false;
    // SMS_FOOTER creatives are appended as plain text and have no click URL.
    if (placement.surface === "SMS_FOOTER") return false;
    if (placement.surface === "CUSTOMER_APP" && !consentGranted) return false;
    const revenueKobo = campaign.pricingModel === "CPC" ? Math.max(0, campaign.cpcKobo ?? 0) : 0;
    await tx.advertisementPlacement.update({
      where: { id: placementId },
      data: { clicks: { increment: 1 } },
    });
    await tx.adClickEvent.create({
      data: { placementId, campaignId, viewerHash: vh, revenueKobo, createdAt: now },
    });
    return true;
  });
  return accepted === true;
}

// ---------------------------------------------------------------------------
// SMS_FOOTER surface (BR-042 full delivery scope) — the notification engine
// asks for an optional footer before dispatching a customer SMS.
//
// Targeting does NOT apply on this surface: an SMS recipient has no
// customer-type / plan-category context at compose time, so footers are
// untargeted by design. Every other serving gate still applies — placement
// ACTIVE · campaign LIVE · advertiser ACTIVE · effective window · budget
// headroom — so an expired or exhausted campaign stops appearing immediately.
//
// Billing honesty: pickSmsFooter() NEVER counts anything. The caller must
// count the impression via recordImpression() only after the SMS provider
// accepts the message, so undelivered SMS never bill. The viewer pseudonym is
// derived from the recipient identifier through the same daily-rotating salted
// hash as web viewers — the raw phone number is never persisted.
// ---------------------------------------------------------------------------
export type SmsFooter = {
  placementId: string;
  campaignId: string;
  text: string; // pre-composed footer text — control-char free, length-capped
};

const SMS_FOOTER_MAX = 90; // keeps the sponsored tail within ~1 extra SMS segment

export async function pickSmsFooter(now: Date, consentGranted = false): Promise<SmsFooter | null> {
  // Sponsored SMS is never appended to a customer notification without explicit opt-in.
  if (!consentGranted) return null;
  const placements = await db.advertisementPlacement.findMany({
    where: { surface: "SMS_FOOTER", status: "ACTIVE" },
    include: {
      campaign: {
        include: { advertiser: { select: { status: true } }, placements: { select: { impressions: true, clicks: true } } },
      },
    },
  });
  const candidates = placements.filter((p) => {
    const c = p.campaign;
    if (c.status !== "LIVE") return false;
    if (c.advertiser.status !== "ACTIVE") return false;
    if (!withinEffectiveWindow(c.startsAt, c.endsAt, now)) return false;
    if (!budgetAllowsNextEvent(c, c.placements.map((x) => ({ impressions: x.impressions, clicks: x.clicks })), "IMPRESSION")) return false;
    return true;
  });
  if (!candidates.length) return null;
  // Weighted rotation among servable footers (same semantics as the web slot).
  const totalWeight = candidates.reduce((s, p) => s + Math.max(1, Math.min(100, p.weight)), 0);
  let roll = Math.random() * totalWeight;
  let chosen = candidates[candidates.length - 1];
  for (const p of candidates) {
    roll -= Math.max(1, Math.min(100, p.weight));
    if (roll <= 0) { chosen = p; break; }
  }
  const title = sanitizeCreativeText(chosen.creativeTitle, SMS_FOOTER_MAX);
  const body = sanitizeCreativeText(chosen.creativeBody, SMS_FOOTER_MAX);
  const text = title && body ? `${title} — ${body}`.slice(0, SMS_FOOTER_MAX) : title ?? body;
  if (!text) return null;
  return { placementId: chosen.id, campaignId: chosen.campaignId, text };
}

// ---------------------------------------------------------------------------
// CAPTIVE_PORTAL surface (RUNBOOK §43) — the /hotspot walk-in banner.
//
// Untargeted by design (same rationale as SMS_FOOTER): a walk-in visitor on
// the public portal carries no customer/account context, so there is nothing
// to target against. Every other serving gate still applies — placement
// ACTIVE · campaign LIVE · advertiser ACTIVE · effective window · budget
// headroom — so an expired or exhausted campaign stops appearing immediately.
//
// Billing honesty mirrors the CUSTOMER_APP slot: the serve endpoint NEVER
// counts anything; the client fetches the tracking pixel (/api/ads/[id],
// rate-limited per IP+placement) only when the banner is actually shown.
// ---------------------------------------------------------------------------
export type CaptiveAd = {
  placementId: string;
  campaignId: string;
  title: string;
  body: string | null;
  imageUrl: string | null;
  targetUrl: string | null;
};

/**
 * Creative URL sanitizer shared by the captive + CUSTOMER_APP serve paths.
 * Two shapes are allowed:
 *   1. platform-hosted uploads — POST /api/ads/upload stores staff-provided
 *      images under public/uploads/ads/ with a fixed name shape; those
 *      same-origin paths are safe by construction (no external host, no
 *      third-party tracking pixels on the portal) and are REQUIRED for the
 *      "uploaded, not external URL" creative rule;
 *   2. plain absolute http(s) URLs (legacy externals) — kept rendering for
 *      rows that predate the upload rail, but nothing else passes: a row
 *      written before the guard could carry javascript:/data:/arbitrary
 *      schemes, and those must never become a browser-side fetch or an open
 *      redirect from the public portal.
 */
/** Only platform-hosted creative images may be fetched by portal browsers. */
export function platformCreativeUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  return /^\/uploads\/ads\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|webp)$/i.test(value) ? value : null;
}

/** Legacy click destinations are syntax-filtered here and DNS/public-host checked at redirect time. */
export function publicHttpUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || value.length > 512) return null;
  try {
    const parsed = new URL(value);
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    return value;
  } catch {
    return null;
  }
}

export async function pickCaptivePlacement(now: Date): Promise<CaptiveAd | null> {
  const picks = await pickCaptivePlacements(now, 1);
  return picks[0] ?? null;
}

/** Weighted rotation WITHOUT replacement: sample up to `limit` servable
 *  placements, each draw proportional to weight, so the slider shuffles the
 *  pool on every load while heavy placements still appear first more often.
 *  Same gates as every other surface — placement ACTIVE · campaign LIVE ·
 *  advertiser ACTIVE · effective window · budget headroom · creative text. */
export async function pickCaptivePlacements(now: Date, limit = 6): Promise<CaptiveAd[]> {
  const placements = await db.advertisementPlacement.findMany({
    where: { surface: "CAPTIVE_PORTAL", status: "ACTIVE" },
    include: {
      campaign: {
        include: { advertiser: { select: { status: true } }, placements: { select: { impressions: true, clicks: true } } },
      },
    },
  });
  const pool = placements.filter((p) => {
    const c = p.campaign;
    if (c.status !== "LIVE") return false;
    if (c.advertiser.status !== "ACTIVE") return false;
    if (!withinEffectiveWindow(c.startsAt, c.endsAt, now)) return false;
    if (!budgetAllowsNextEvent(c, c.placements.map((x) => ({ impressions: x.impressions, clicks: x.clicks })), "IMPRESSION")) return false;
    // Honesty gate (2026-11-29): a placement with NO creative text must not
    // serve. The banner's title falls back to the internal placement name
    // when creativeTitle is empty, so a creative-less row used to render as
    // a bare internal label ("Captive banner Nov") that reads as "no advert"
    // to the walk-in — worse than rendering nothing. Same rule as
    // pickSmsFooter (no text → no serve) and the CUSTOMER_APP slot.
    if (!hasCreativeText(p.creativeTitle, p.creativeBody)) return false;
    return true;
  });
  const weightOf = (p: (typeof pool)[number]) => Math.max(1, Math.min(100, p.weight));
  const picks: (typeof pool) = [];
  while (picks.length < limit && pool.length > 0) {
    const totalWeight = pool.reduce((s, p) => s + weightOf(p), 0);
    let roll = Math.random() * totalWeight;
    let idx = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      roll -= weightOf(pool[i]);
      if (roll <= 0) { idx = i; break; }
    }
    picks.push(pool.splice(idx, 1)[0]);
  }
  return picks.map((chosen) => ({
    placementId: chosen.id,
    campaignId: chosen.campaignId,
    title: sanitizeCreativeText(chosen.creativeTitle, 120) ?? chosen.name,
    body: sanitizeCreativeText(chosen.creativeBody, 240),
    imageUrl: platformCreativeUrlOrNull(chosen.creativeImageUrl),
    targetUrl: publicHttpUrlOrNull(chosen.targetUrl),
  }));
}
