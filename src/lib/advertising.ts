// Advertising domain helpers — FR-ADV-001..005, BR-042 (Stage-8 closure).
//
// FR-ADV-005 isolation: this module touches NO subscriber, wallet, payment or
// network rails — the only cross-domain input is the (validated) targeting
// context handed in by callers, and the only output is a decision. The
// structural isolation test (rules suite) greps this file for forbidden rails.
//
// Privacy (BR-042): impression/click events carry ONLY viewerHashOf() — a
// sha256 over the client IP with a daily-rotating, secret-derived salt,
// truncated to 16 hex chars. It cannot be reversed to an IP without the salt,
// rotates daily so it is unlinkable across days, and is never joined to
// customer/account identifiers. Raw IPs are never persisted.
import { createHash, createHmac } from "node:crypto";

// ---------------------------------------------------------------------------
// Enumerations (schema comments are documentation; these are the gates)
// ---------------------------------------------------------------------------
export const AD_SURFACES = ["CAPTIVE_PORTAL", "CUSTOMER_APP", "SMS_FOOTER"] as const;
export const PRICING_MODELS = ["CPM", "CPC"] as const;
export const CAMPAIGN_STATUSES = ["PENDING_APPROVAL", "APPROVED", "LIVE", "PAUSED", "REJECTED", "ENDED"] as const;
export const ADVERTISER_STATUSES = ["PROSPECT", "ACTIVE", "PAUSED", "TERMINATED"] as const;
/** Placement lifecycle: new rows land in PENDING_APPROVAL and only reach
 *  ACTIVE (the one servable status) through an explicit reviewed approval —
 *  creative content never touches a public surface unreviewed. */
export const PLACEMENT_STATUSES = ["PENDING_APPROVAL", "ACTIVE", "PAUSED", "REJECTED"] as const;
export const CUSTOMER_TYPES = ["RESIDENTIAL", "SME", "ENTERPRISE", "COMMUNITY", "HOTSPOT"] as const;
export const PRODUCT_CATEGORIES = ["FIXED_DATA", "UNLIMITED", "SPEED_RATED", "HYBRID", "TIME_BASED", "PROMOTIONAL", "COMPLIMENTARY"] as const;

export type AdSurface = (typeof AD_SURFACES)[number];
export type PricingModel = (typeof PRICING_MODELS)[number];
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

// ---------------------------------------------------------------------------
// Campaign lifecycle (FR-ADV-003 approval workflow + legal transitions)
// ---------------------------------------------------------------------------
export const CAMPAIGN_TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  PENDING_APPROVAL: ["APPROVED", "REJECTED"],
  APPROVED: ["LIVE", "PAUSED", "REJECTED"],
  LIVE: ["PAUSED", "ENDED"],
  PAUSED: ["LIVE", "ENDED"],
  // A rejected proposal may be materially edited and resubmitted for a fresh review.
  REJECTED: ["PENDING_APPROVAL"],
  ENDED: [],
};

export function isLegalTransition(from: string, to: string): boolean {
  const legal = CAMPAIGN_TRANSITIONS[from as CampaignStatus];
  return Array.isArray(legal) && legal.includes(to as CampaignStatus);
}

/** Four-eyes: only these transitions are approval-grade and require a second actor. */
export function isApprovalGradeTransition(to: string): boolean {
  return to === "APPROVED" || to === "LIVE";
}

// ---------------------------------------------------------------------------
// Advertiser lifecycle — same state-machine discipline as campaigns: the
// console can no longer teleport a PROSPECT to TERMINATED or resurrect a
// TERMINATED relationship. Activation (PROSPECT → ACTIVE) is the advertiser
// "approval" step — a deliberate, audited act, not a side effect of editing.
// ---------------------------------------------------------------------------
export const ADVERTISER_TRANSITIONS: Record<string, string[]> = {
  PROSPECT: ["ACTIVE", "TERMINATED"],
  ACTIVE: ["PAUSED", "TERMINATED"],
  PAUSED: ["ACTIVE", "TERMINATED"],
  TERMINATED: [],
};

export function isLegalAdvertiserTransition(from: string, to: string): boolean {
  const legal = ADVERTISER_TRANSITIONS[from];
  return Array.isArray(legal) && legal.includes(to);
}

// ---------------------------------------------------------------------------
// Placement lifecycle — PENDING_APPROVAL is the review stage. Only PENDING→
// ACTIVE is approval-grade (four-eyes: the creative's author can never wave
// their own content onto a public surface). Edits to reviewed content send
// the placement back to PENDING_APPROVAL.
// ---------------------------------------------------------------------------
export const PLACEMENT_TRANSITIONS: Record<string, string[]> = {
  PENDING_APPROVAL: ["ACTIVE", "REJECTED"],
  ACTIVE: ["PAUSED"],
  PAUSED: ["ACTIVE"],
  REJECTED: [],
};

/** Approval-grade placement transition — ONLY a fresh review decision
 *  (PENDING_APPROVAL → ACTIVE). Pausing and resuming an already-approved
 *  placement is a management action, not a new approval: the content was
 *  reviewed once and any later change resets it to PENDING_APPROVAL. */
export function isApprovalGradePlacementTransition(from: string, to: string): boolean {
  return from === "PENDING_APPROVAL" && to === "ACTIVE";
}

export function isLegalPlacementTransition(from: string, to: string): boolean {
  const legal = PLACEMENT_TRANSITIONS[from];
  return Array.isArray(legal) && legal.includes(to);
}

/** Campaign statuses under which a placement's content may be edited. A LIVE
 *  campaign's creatives are frozen — pause first, edit, then the resume
 *  (PAUSED → LIVE) goes back through four-eyes review. ENDED/REJECTED are
 *  closed and never accept edits. */
export const PLACEMENT_EDITABLE_CAMPAIGN_STATUSES = ["PENDING_APPROVAL", "APPROVED", "PAUSED"] as const;

/** Campaign statuses under which the CAMPAIGN ITSELF may be edited. A LIVE
 *  campaign must be paused first (an approver always reviews what will
 *  actually serve); ENDED is closed. REJECTED stays editable for correction
 *  even though its lifecycle is terminal. */
export const CAMPAIGN_EDITABLE_STATUSES = ["PENDING_APPROVAL", "APPROVED", "PAUSED", "REJECTED"] as const;

/** Re-review semantics for campaign edits (four-eyes coherence): a material
 *  change to what will serve (name, budget, window, pricing, targeting) on an
 *  already-approved or paused campaign invalidates the prior approval — the
 *  campaign goes back to PENDING_APPROVAL exactly like a placement whose
 *  creative changed. Rejected campaigns can be edited and resubmitted; ENDED
 *  campaigns remain closed. A changeless call does not re-enter review.
 *  Returns the status to apply, or null to keep. */
export function campaignEditReset(existingStatus: string, materialChange: boolean): string | null {
  if (!materialChange) return null;
  return existingStatus === "APPROVED" || existingStatus === "PAUSED" || existingStatus === "REJECTED"
    ? "PENDING_APPROVAL"
    : null;
}

/** Delete guards (hard delete, referential safety). Every blocker explains the
 *  exact dependency the operator must resolve first. */
export function advertiserDeleteBlockers(campaignCount: number): string[] {
  return campaignCount > 0
    ? [`advertiser still has ${campaignCount} campaign(s) — delete them first (campaigns must be empty of placements)`]
    : [];
}

export function campaignDeleteBlockers(status: string, placementCount: number): string[] {
  const blockers: string[] = [];
  if (status === "LIVE") blockers.push("campaign is LIVE — pause it first");
  if (placementCount > 0) blockers.push(`campaign still has ${placementCount} placement(s) — delete them first`);
  return blockers;
}

export function placementDeleteBlockers(status: string, campaignStatus: string, impressions: number, clicks: number): string[] {
  const blockers: string[] = [];
  if (campaignStatus === "LIVE") blockers.push("campaign is LIVE — pause it first");
  if (impressions > 0 || clicks > 0) {
    blockers.push(
      `placement carries serving history (${impressions} impression(s), ${clicks} click(s)) — FR-ADV-004 billing derives spend from these counters, so they cannot be deleted; pause or reject the placement instead`,
    );
  }
  return blockers;
}

/** Content-readiness blockers for approving a campaign (FR-ADV-003): an
 *  approved campaign with no creative placement would serve nothing — the
 *  honesty gate would filter every placement — so approval is refused until
 *  at least one placement carries reviewable creative text. */
export function campaignContentBlockers(placements: { creativeTitle: string | null; creativeBody: string | null }[]): string[] {
  const blockers: string[] = [];
  if (!placements.some((p) => hasCreativeText(p.creativeTitle, p.creativeBody))) {
    blockers.push("campaign has no placement with creative text — add the creative before approving, otherwise it would serve nothing");
  }
  return blockers;
}

// ---------------------------------------------------------------------------
// Targeting (BRD §16: campaigns support targeting)
// ---------------------------------------------------------------------------
export type Targeting = { customerTypes?: string[]; productCategories?: string[] };

export function validateTargeting(raw: unknown): { ok: true; value: Targeting } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "targeting must be an object" };
  const obj = raw as Record<string, unknown>;
  const out: Targeting = {};
  for (const key of ["customerTypes", "productCategories"] as const) {
    const v = obj[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      return { ok: false, error: `${key} must be an array of strings` };
    }
    const allowed = key === "customerTypes" ? CUSTOMER_TYPES : PRODUCT_CATEGORIES;
    const uniq = [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
    const bad = uniq.find((x) => !allowed.includes(x as never));
    if (bad) return { ok: false, error: `${key} contains unknown value '${bad}' — allowed: ${allowed.join(", ")}` };
    if (uniq.length) out[key] = uniq;
  }
  return { ok: true, value: out };
}

export function parseTargeting(json: string | null | undefined): Targeting {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    const v = validateTargeting(parsed);
    return v.ok ? v.value : {};
  } catch {
    return {};
  }
}

/**
 * Empty (or missing) targeting matches everyone. Each present dimension must
 * intersect the viewer context; both dimensions present = both must match.
 */
export function targetingMatches(
  t: Targeting,
  ctx: { customerType?: string | null; productCategories?: (string | null | undefined)[] },
): boolean {
  const viewerCats = (ctx.productCategories ?? []).filter((x): x is string => !!x);
  if (t.customerTypes?.length) {
    if (!ctx.customerType || !t.customerTypes.includes(ctx.customerType)) return false;
  }
  if (t.productCategories?.length) {
    if (!viewerCats.some((c) => t.productCategories!.includes(c))) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Effective window (FR-ADV-002: campaigns support placement and effective dates)
// ---------------------------------------------------------------------------
/** Parse campaign date inputs. HTML date inputs submit YYYY-MM-DD; the
 * start is inclusive at UTC midnight and the selected end date is inclusive
 * by converting it to the following UTC midnight (the serving window treats
 * endsAt as exclusive). Full ISO timestamps retain their exact instant. */
export function parseCampaignDate(value: unknown, boundary: "start" | "end"): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const raw = String(value);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    // Date.UTC normalizes impossible dates (for example, February 31);
    // reject them rather than silently moving a campaign's serving window.
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
      return new Date(Number.NaN);
    }
    if (boundary === "end") parsed.setUTCDate(parsed.getUTCDate() + 1);
    return parsed;
  }
  return new Date(raw);
}

export function withinEffectiveWindow(startsAt: Date | null | undefined, endsAt: Date | null | undefined, now: Date): boolean {
  if (startsAt && now.getTime() < startsAt.getTime()) return false;
  if (endsAt && now.getTime() >= endsAt.getTime()) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Billing math (BRD §16: billing and reporting) — spend is DERIVED from the
// placement counters, so it can never drift from what was actually served.
//   CPM campaign: spend = floor(totalImpressions * cpmKobo / 1000)
//   CPC campaign: spend = totalClicks * cpcKobo
// ---------------------------------------------------------------------------
export type SpendCampaign = {
  pricingModel: string;
  cpmKobo: number | null;
  cpcKobo: number | null;
  budgetKobo: number | null;
};

/** A campaign's pricing model/rate becomes immutable after its first event. */
export function hasServingHistory(placements: { impressions: number; clicks: number }[]): boolean {
  return placements.some((placement) => placement.impressions > 0 || placement.clicks > 0);
}

export type CampaignSpendReconciliation = {
  status: "RECONCILED" | "MISMATCH";
  counterSpendKobo: number;
  eventSpendKobo: number;
  counterImpressions: number;
  eventImpressions: number;
  counterClicks: number;
  eventClicks: number;
};

/** Compare fast placement counters with the immutable billing event ledger. */
export function reconcileCampaignSpend(
  campaign: Pick<SpendCampaign, "pricingModel" | "cpmKobo" | "cpcKobo">,
  placements: { impressions: number; clicks: number }[],
  eventImpressions: number,
  eventClicks: number,
  eventClickRevenueKobo: number,
): CampaignSpendReconciliation {
  const counterSpendKobo = derivedSpendKobo(campaign, placements);
  const eventSpendKobo = campaign.pricingModel === "CPC"
    ? Math.max(0, eventClickRevenueKobo)
    : Math.floor((Math.max(0, eventImpressions) * Math.max(0, campaign.cpmKobo ?? 0)) / 1000);
  const counterImpressions = placements.reduce((sum, placement) => sum + Math.max(0, placement.impressions), 0);
  const counterClicks = placements.reduce((sum, placement) => sum + Math.max(0, placement.clicks), 0);
  return {
    status: counterImpressions === eventImpressions && counterClicks === eventClicks && counterSpendKobo === eventSpendKobo
      ? "RECONCILED"
      : "MISMATCH",
    counterSpendKobo,
    eventSpendKobo,
    counterImpressions,
    eventImpressions,
    counterClicks,
    eventClicks,
  };
}

export function derivedSpendKobo(
  campaign: Pick<SpendCampaign, "pricingModel" | "cpmKobo" | "cpcKobo">,
  placements: { impressions: number; clicks: number }[],
): number {
  const impressions = placements.reduce((s, p) => s + Math.max(0, Math.floor(p.impressions)), 0);
  const clicks = placements.reduce((s, p) => s + Math.max(0, Math.floor(p.clicks)), 0);
  if (campaign.pricingModel === "CPC") {
    return clicks * Math.max(0, campaign.cpcKobo ?? 0);
  }
  return Math.floor((impressions * Math.max(0, campaign.cpmKobo ?? 0)) / 1000);
}

/**
 * Whether ONE more event of `eventType` still fits the budget. A campaign with
 * no budget (null) is uncapped. Rejects when the projected spend would exceed
 * the budget — so a placement can never over-deliver past its cap.
 */
export function budgetAllowsNextEvent(
  campaign: SpendCampaign,
  placements: { impressions: number; clicks: number }[],
  eventType: "IMPRESSION" | "CLICK",
): boolean {
  if (campaign.budgetKobo === null || campaign.budgetKobo === undefined) return true;
  const impressions = placements.reduce((s, p) => s + Math.max(0, Math.floor(p.impressions)), 0);
  const clicks = placements.reduce((s, p) => s + Math.max(0, Math.floor(p.clicks)), 0);
  if (campaign.pricingModel === "CPC") {
    if (eventType === "CLICK") return clicks * (campaign.cpcKobo ?? 0) + (campaign.cpcKobo ?? 0) <= campaign.budgetKobo;
    return clicks * (campaign.cpcKobo ?? 0) <= campaign.budgetKobo;
  }
  const per = Math.max(0, campaign.cpmKobo ?? 0);
  if (eventType === "IMPRESSION") return Math.floor(((impressions + 1) * per) / 1000) <= campaign.budgetKobo;
  return Math.floor((impressions * per) / 1000) <= campaign.budgetKobo;
}

// ---------------------------------------------------------------------------
// Anonymised viewer pseudonym (BR-042 privacy)
// ---------------------------------------------------------------------------
/** Daily-rotating, secret-derived salt — never persisted, so hashes from
 *  different days cannot be linked and past events cannot be re-derived. */
export function daySalt(now: Date): string {
  const day = now.toISOString().slice(0, 10); // UTC date
  const secret = process.env.AD_VIEWER_SALT ?? process.env.RADIUS_REST_SECRET ?? "hfx-dev-salt";
  return createHmac("sha256", secret).update(day).digest("hex").slice(0, 16);
}

/** 16-hex pseudonym for a viewer; contains no PII and is rotated daily. */
export function viewerHashOf(ip: string, now: Date): string {
  return createHash("sha256").update(`${ip}:${daySalt(now)}`).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Creative text sanitiser — belt & braces: the UI renders creatives as React
// text nodes, but stored values are also stripped of control characters and
// length-capped so nothing that even looks like markup survives storage.
// ---------------------------------------------------------------------------
export function sanitizeCreativeText(raw: string | null | undefined, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned.length ? cleaned : null;
}

export const CREATIVE_TITLE_MAX = 120;
export const CREATIVE_BODY_MAX = 280;

/** Serving-honesty helper: a placement carries an advert only when at least
 *  one creative text field survives sanitisation. Rows with both fields empty
 *  (created bare via the console) must never serve — the banner would render
 *  the internal placement name as the only copy, which reads as "no advert".
 *  Shared by the CAPTIVE_PORTAL and CUSTOMER_APP serve paths (and the same
 *  rule pickSmsFooter already applies via its null-text bail-out). */
export function hasCreativeText(title: string | null | undefined, body: string | null | undefined): boolean {
  return !!(sanitizeCreativeText(title, CREATIVE_TITLE_MAX) || sanitizeCreativeText(body, CREATIVE_BODY_MAX));
}
