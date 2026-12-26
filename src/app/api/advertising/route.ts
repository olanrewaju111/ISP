// GET/POST /api/advertising — FR-ADV-001..005 + BR-042 Stage-8 closure.
//
// Adversarial hardening: requires the DEDICATED advertising.read/advertising.write
// permissions (FR-ADV-005 isolation — products.write no longer grants ad admin);
// campaign AND placement lifecycles are legal-transition state machines;
// approval-grade transitions enforce FOUR-EYES (the creator/author can never
// approve or go-live their own campaign or wave their own creative onto a
// public surface); pricing/targeting/creatives are validated; every mutation
// is audit-logged; target URLs re-run the public-host guard at write time and
// creative images must use a verified platform upload path (/uploads/ads/<file>);
// external image URLs are rejected for new writes. Approval decisions are stamped
// (approvedBy/approvedAt) so the review
// trail is data-backed, not just an audit-log line.
import { NextRequest } from "next/server";
import { access } from "node:fs/promises";
import path from "node:path";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";
import { checkPublicHttpUrl } from "@/lib/url-guard";
import { headAdCreative, isSeaweedFsStorageEnabled } from "@/lib/seaweedfs-s3";
import {
  AD_SURFACES, ADVERTISER_STATUSES, ADVERTISER_TRANSITIONS, CAMPAIGN_TRANSITIONS, isApprovalGradeTransition,
  isLegalTransition, isLegalAdvertiserTransition, validateTargeting, sanitizeCreativeText,
  CREATIVE_TITLE_MAX, CREATIVE_BODY_MAX, PRICING_MODELS, derivedSpendKobo, hasCreativeText,
  campaignContentBlockers, hasServingHistory, PLACEMENT_TRANSITIONS, isLegalPlacementTransition,
  isApprovalGradePlacementTransition, PLACEMENT_EDITABLE_CAMPAIGN_STATUSES,
  CAMPAIGN_EDITABLE_STATUSES, campaignEditReset, parseCampaignDate, advertiserDeleteBlockers,
  campaignDeleteBlockers, placementDeleteBlockers,
} from "@/lib/advertising";

/** Convert user-entered naira to Prisma Int kobo without silently rounding
 *  sub-kobo precision or overflowing the signed 32-bit database column. */
function nairaToKobo(raw: unknown, field: string, allowZero = false): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value <= 0)) {
    throw new ApiError("VALIDATION", `${field} must be ${allowZero ? "a non-negative" : "a positive"} naira amount`);
  }
  const scaled = value * 100;
  const kobo = Math.round(scaled);
  if (Math.abs(scaled - kobo) > 1e-7) {
    throw new ApiError("VALIDATION", `${field} must have no more than 2 decimal places`);
  }
  if (!Number.isSafeInteger(kobo) || kobo > 2_147_483_647 || (!allowZero && kobo < 1)) {
    throw new ApiError("VALIDATION", `${field} is outside the supported amount range`);
  }
  return kobo;
}

async function guardPublicUrl(raw: string, field: string): Promise<string> {
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    throw new ApiError("VALIDATION", `${field} must be a valid web address`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ApiError("VALIDATION", `${field} must be an http(s) URL`);
  const verdict = await checkPublicHttpUrl(candidate);
  if (!verdict.allowed) throw new ApiError("VALIDATION", `${field} must be a public web address — ${verdict.reason ?? "rejected"}`);
  return candidate;
}

/** creativeImageUrl additionally accepts the upload rail's platform-hosted
 *  shape: POST /api/ads/upload stores banners under public/uploads/ads/ and
 *  returns their same-origin path (/uploads/ads/<file>), which the serve-time
 *  sanitizer (publicHttpUrlOrNull) already whitelists. That path is not a web
 *  address, so running it through guardPublicUrl mangles it into
 *  https:///uploads/ads/x.png — the WHATWG parser then reads "uploads" as the
 *  host and the SSRF guard rejects the write ("URL host must be a DNS name or
 *  public IP"). Accept the exact same shape here so the upload flow round-
 *  trips write→serve; anything else still has to be a public http(s) address. */
async function guardCreativeImageUrl(raw: string): Promise<string> {
  const trimmed = raw.trim();
  // Advertising creatives must be platform-hosted. External image URLs expose
  // every portal visitor to third-party tracking and bypass upload validation.
  // Legacy external URLs remain readable for existing rows, but all new writes
  // (create and edit) must use the authenticated upload endpoint.
  const localPath = /^\/uploads\/ads\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|webp)$/i.test(trimmed);
  const objectPath = /^\/api\/ads\/creative\/(ad-[a-f0-9]{16}\.webp)$/i.exec(trimmed);
  if (!localPath && !objectPath) {
    throw new ApiError("VALIDATION", "creativeImageUrl must be a platform upload path — upload the banner using the creative upload control");
  }
  if (objectPath) {
    if (!isSeaweedFsStorageEnabled()) {
      throw new ApiError("VALIDATION", "SeaweedFS creative storage is not enabled — upload the banner again");
    }
    // A genuine 404 is a validation failure; storage/network errors must
    // propagate as server failures instead of being misreported as bad input.
    if (!(await headAdCreative(objectPath[1]))) {
      throw new ApiError("VALIDATION", "the uploaded banner is no longer available — upload it again before saving");
    }
  } else {
    try {
      await access(path.join(process.cwd(), "public", trimmed.slice(1)));
    } catch {
      throw new ApiError("VALIDATION", "the uploaded banner is no longer available — upload it again before saving");
    }
  }
  return trimmed;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "advertising.read");
    const advertisers = await db.advertiser.findMany({
      include: { campaigns: { include: { placements: true } } },
      orderBy: { createdAt: "asc" },
    });
    return ok({
      advertisers: advertisers.map((a) => ({
        id: a.id, name: a.name, contactEmail: a.contactEmail, status: a.status, notes: a.notes,
        campaigns: a.campaigns.map((c) => {
          const spendKobo = derivedSpendKobo(c, c.placements);
          return {
            id: c.id, name: c.name, status: c.status, startsAt: c.startsAt, endsAt: c.endsAt,
            budgetNaira: c.budgetKobo !== null ? c.budgetKobo / 100 : null,
            pricingModel: c.pricingModel,
            cpmNaira: c.cpmKobo !== null ? c.cpmKobo / 100 : null,
            cpcNaira: c.cpcKobo !== null ? c.cpcKobo / 100 : null,
            spendNaira: spendKobo / 100,
            budgetRemainingNaira: c.budgetKobo !== null ? Math.max(0, c.budgetKobo - spendKobo) / 100 : null,
            targeting: c.targetingJson ? JSON.parse(c.targetingJson) : {},
            createdBy: c.createdBy,
            approvedBy: c.approvedBy,
            approvedAt: c.approvedAt,
            notes: c.notes,
            placements: c.placements.map((p) => ({
              id: p.id, name: p.name, surface: p.surface, status: p.status,
              creativeTitle: p.creativeTitle, creativeBody: p.creativeBody, creativeImageUrl: p.creativeImageUrl,
              targetUrl: p.targetUrl, weight: p.weight,
              createdBy: p.createdBy, approvedBy: p.approvedBy, approvedAt: p.approvedAt, note: p.note,
              impressions: p.impressions, clicks: p.clicks,
              ctr: p.impressions ? +((p.clicks / p.impressions) * 100).toFixed(2) : 0,
            })),
          };
        }),
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await req.json();
    const action = String(body.action ?? "CREATE_ADVERTISER");

    if (action === "CREATE_ADVERTISER") {
      const user = await requirePermission(req, "advertising.write");
      const name = String(body.name ?? "").trim();
      if (!name) throw new ApiError("VALIDATION", "name is required");
      // New advertisers always start as PROSPECT — activation (PROSPECT →
      // ACTIVE) is the separate, audited advertiser-approval step via
      // UPDATE_ADVERTISER, never a creation-time field.
      if (body.status && String(body.status) !== "PROSPECT") {
        throw new ApiError("VALIDATION", "new advertisers start as PROSPECT — activate via UPDATE_ADVERTISER");
      }
      if (body.contactEmail) {
        const email = String(body.contactEmail).trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError("VALIDATION", "contactEmail must be a valid email address");
      }
      const adv = await db.$transaction(async (tx) => {
        const created = await tx.advertiser.create({
          data: {
            name, contactEmail: body.contactEmail ? String(body.contactEmail).trim() : null,
            status: "PROSPECT", notes: body.notes ? sanitizeCreativeText(String(body.notes), 500) : null,
          },
        });
        await auditInTx(tx, { actor: user, action: "ADVERTISER_CREATE", entityType: "Advertiser", entityId: created.id, after: { name: created.name, status: created.status } });
        return created;
      });
      return ok({ advertiser: { id: adv.id, name: adv.name, status: adv.status } }, 201);
    }

    if (action === "UPDATE_ADVERTISER") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.advertiserId) throw new ApiError("VALIDATION", "advertiserId is required");
      const existing = await db.advertiser.findUnique({ where: { id: String(body.advertiserId) } });
      if (!existing) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name) throw new ApiError("VALIDATION", "name cannot be empty");
        data.name = name;
      }
      if (body.contactEmail !== undefined) {
        const email = body.contactEmail === null ? null : String(body.contactEmail).trim();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError("VALIDATION", "contactEmail must be a valid email address");
        data.contactEmail = email || null;
      }
      if (body.notes !== undefined) {
        data.notes = body.notes === null ? null : sanitizeCreativeText(String(body.notes), 500);
      }
      if (body.status !== undefined && body.status !== existing.status) {
        const status = String(body.status);
        if (!ADVERTISER_STATUSES.includes(status as never)) {
          throw new ApiError("VALIDATION", `status must be one of ${ADVERTISER_STATUSES.join(", ")}`);
        }
        // Advertiser status changes walk the legal-transition machine — the
        // console can no longer teleport a PROSPECT to TERMINATED or
        // resurrect a TERMINATED relationship. Activation is the approval step.
        if (!isLegalAdvertiserTransition(existing.status, status)) {
          throw new ApiError("VALIDATION", `illegal advertiser transition ${existing.status} -> ${status} — allowed: ${(ADVERTISER_TRANSITIONS[existing.status] ?? []).join(", ") || "none"}`);
        }
        data.status = status;
      }
      if (!Object.keys(data).length) throw new ApiError("VALIDATION", "nothing to update");
      const adv = await db.$transaction(async (tx) => {
        const locked = await tx.$executeRaw`UPDATE "Advertiser" SET "name" = "name" WHERE "id" = ${existing.id}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
        const current = await tx.advertiser.findUnique({ where: { id: existing.id } });
        if (!current) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
        if (JSON.stringify(current) !== JSON.stringify(existing)) {
          throw new ApiError("CONFLICT", "Advertiser changed while this edit was being saved. Reload and retry.", 409);
        }
        const updated = await tx.advertiser.update({ where: { id: existing.id }, data });
        await auditInTx(tx, { actor: user, action: "ADVERTISER_STATUS", entityType: "Advertiser", entityId: updated.id, before: { status: existing.status }, after: { ...data } });
        return updated;
      });
      return ok({ advertiser: { id: adv.id, status: adv.status, name: adv.name } });
    }

    if (action === "CREATE_CAMPAIGN") {
      const user = await requirePermission(req, "advertising.write");
      const name = String(body.name ?? "").trim();
      if (!name || !body.advertiserId) throw new ApiError("VALIDATION", "name and advertiserId are required");
      const advertiser = await db.advertiser.findUnique({ where: { id: String(body.advertiserId) } });
      if (!advertiser) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
      if (advertiser.status !== "ACTIVE") throw new ApiError("VALIDATION", "campaigns can only be created for ACTIVE advertisers");
      const budgetNaira = body.budgetNaira === undefined || body.budgetNaira === null ? null : Number(body.budgetNaira);
      const budgetKobo = budgetNaira === null ? null : nairaToKobo(budgetNaira, "budgetNaira", true);
      const pricingModel = String(body.pricingModel ?? "CPM");
      if (!PRICING_MODELS.includes(pricingModel as never)) {
        throw new ApiError("VALIDATION", `pricingModel must be one of ${PRICING_MODELS.join(", ")}`);
      }
      const cpmNaira = body.cpmNaira === undefined || body.cpmNaira === null ? null : Number(body.cpmNaira);
      const cpcNaira = body.cpcNaira === undefined || body.cpcNaira === null ? null : Number(body.cpcNaira);
      const cpmKobo = cpmNaira === null ? null : nairaToKobo(cpmNaira, "cpmNaira");
      const cpcKobo = cpcNaira === null ? null : nairaToKobo(cpcNaira, "cpcNaira");
      if (pricingModel === "CPM" && (cpmNaira === null || cpmNaira === undefined)) throw new ApiError("VALIDATION", "CPM campaigns require cpmNaira");
      if (pricingModel === "CPC" && (cpcNaira === null || cpcNaira === undefined)) throw new ApiError("VALIDATION", "CPC campaigns require cpcNaira");
      const targeting = validateTargeting(body.targeting);
      if (!targeting.ok) throw new ApiError("VALIDATION", targeting.error);
      const startsAt = parseCampaignDate(body.startsAt, "start");
      const endsAt = parseCampaignDate(body.endsAt, "end");
      for (const [label, d] of [["startsAt", startsAt], ["endsAt", endsAt]] as const) {
        if (d && Number.isNaN(d.getTime())) throw new ApiError("VALIDATION", `${label} is not a valid date`);
      }
      if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
        throw new ApiError("VALIDATION", "endsAt must be after startsAt");
      }
      const camp = await db.$transaction(async (tx) => {
        const locked = await tx.$executeRaw`UPDATE "Advertiser" SET "name" = "name" WHERE "id" = ${advertiser.id}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
        const currentAdvertiser = await tx.advertiser.findUnique({ where: { id: advertiser.id } });
        if (!currentAdvertiser || currentAdvertiser.status !== "ACTIVE") {
          throw new ApiError("CONFLICT", "Advertiser is no longer ACTIVE; campaign was not created.", 409);
        }
        const created = await tx.advertisingCampaign.create({
          data: {
            advertiserId: currentAdvertiser.id,
            name,
            status: "PENDING_APPROVAL", // FR-ADV-003 approval workflow
            startsAt, endsAt,
            budgetKobo,
            pricingModel,
            cpmKobo: pricingModel === "CPM" ? cpmKobo : null,
            cpcKobo: pricingModel === "CPC" ? cpcKobo : null,
            targetingJson: Object.keys(targeting.value).length ? JSON.stringify(targeting.value) : null,
            createdBy: user.userId, // four-eyes base: this actor can never approve it
            notes: body.notes ? sanitizeCreativeText(String(body.notes), 500) : null,
          },
        });
        await auditInTx(tx, { actor: user, action: "CAMPAIGN_CREATE", entityType: "AdvertisingCampaign", entityId: created.id, after: { name: created.name, advertiser: currentAdvertiser.name, pricingModel, budgetKobo: created.budgetKobo } });
        return created;
      });
      return ok({ campaign: { id: camp.id, name: camp.name, status: camp.status, pricingModel: camp.pricingModel, cpmNaira: camp.cpmKobo === null ? null : camp.cpmKobo / 100, cpcNaira: camp.cpcKobo === null ? null : camp.cpcKobo / 100, budgetNaira: camp.budgetKobo === null ? null : camp.budgetKobo / 100 } }, 201);
    }

    if (action === "UPDATE_CAMPAIGN") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.campaignId) throw new ApiError("VALIDATION", "campaignId is required");
      const existing = await db.advertisingCampaign.findUnique({ where: { id: String(body.campaignId) }, include: { placements: true } });
      if (!existing) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
      // Edits are only allowed pre-LIVE (LIVE campaigns must be paused first)
      // so an approver always reviews what will actually serve. PAUSED is
      // editable — pause-then-edit is the documented flow; ENDED is closed.
      if (!(CAMPAIGN_EDITABLE_STATUSES as readonly string[]).includes(existing.status)) {
        throw new ApiError(
          "VALIDATION",
          existing.status === "LIVE"
            ? "campaign is LIVE — pause it first, then edit"
            : `campaign in status ${existing.status} cannot be edited`,
        );
      }
      const data: Record<string, unknown> = {};
      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name) throw new ApiError("VALIDATION", "name cannot be empty");
        data.name = name;
      }
      if (body.budgetNaira !== undefined) {
        // Explicit null clears the cap (campaign becomes uncapped) — Number(null)
        // is 0, which would silently book a zero budget that exhausts instantly.
        if (body.budgetNaira === null) {
          data.budgetKobo = null;
        } else {
          data.budgetKobo = nairaToKobo(body.budgetNaira, "budgetNaira", true);
        }
      }
      if (body.startsAt !== undefined || body.endsAt !== undefined) {
        const startsAt = body.startsAt !== undefined ? parseCampaignDate(body.startsAt, "start") : existing.startsAt;
        const endsAt = body.endsAt !== undefined ? parseCampaignDate(body.endsAt, "end") : existing.endsAt;
        for (const [label, d] of [["startsAt", startsAt], ["endsAt", endsAt]] as const) {
          if (d && Number.isNaN(d.getTime())) throw new ApiError("VALIDATION", `${label} is not a valid date`);
        }
        if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) throw new ApiError("VALIDATION", "endsAt must be after startsAt");
        data.startsAt = startsAt;
        data.endsAt = endsAt;
      }
      if (body.pricingModel !== undefined || body.cpmNaira !== undefined || body.cpcNaira !== undefined) {
        const pricingModel = String(body.pricingModel ?? existing.pricingModel);
        if (!PRICING_MODELS.includes(pricingModel as never)) throw new ApiError("VALIDATION", `pricingModel must be one of ${PRICING_MODELS.join(", ")}`);
        const cpmNaira = body.cpmNaira !== undefined ? (body.cpmNaira === null ? null : Number(body.cpmNaira)) : (existing.cpmKobo !== null ? existing.cpmKobo / 100 : null);
        const cpcNaira = body.cpcNaira !== undefined ? (body.cpcNaira === null ? null : Number(body.cpcNaira)) : (existing.cpcKobo !== null ? existing.cpcKobo / 100 : null);
        const cpmKobo = cpmNaira === null ? null : nairaToKobo(cpmNaira, "cpmNaira");
        const cpcKobo = cpcNaira === null ? null : nairaToKobo(cpcNaira, "cpcNaira");
        if (pricingModel === "CPM" && cpmKobo === null) throw new ApiError("VALIDATION", "CPM campaigns require cpmNaira");
        if (pricingModel === "CPC" && cpcKobo === null) throw new ApiError("VALIDATION", "CPC campaigns require cpcNaira");
        data.pricingModel = pricingModel;
        data.cpmKobo = pricingModel === "CPM" ? cpmKobo : null;
        data.cpcKobo = pricingModel === "CPC" ? cpcKobo : null;
      }
      if (body.targeting !== undefined) {
        const targeting = validateTargeting(body.targeting);
        if (!targeting.ok) throw new ApiError("VALIDATION", targeting.error);
        data.targetingJson = Object.keys(targeting.value).length ? JSON.stringify(targeting.value) : null;
      }
      if (!Object.keys(data).length) throw new ApiError("VALIDATION", "nothing to update");
      const pricingChanged =
        (data.pricingModel !== undefined && data.pricingModel !== existing.pricingModel)
        || (data.cpmKobo !== undefined && data.cpmKobo !== existing.cpmKobo)
        || (data.cpcKobo !== undefined && data.cpcKobo !== existing.cpcKobo);
      if (pricingChanged && hasServingHistory(existing.placements)) {
        throw new ApiError(
          "CONFLICT",
          "Pricing model and rates are immutable after the first impression or click. Create a new campaign to preserve the historical billing ledger.",
          409,
        );
      }
      // Four-eyes coherence: a material change to what will serve (every field
      // this action accepts is material) on an APPROVED or PAUSED campaign
      // invalidates the prior approval — back to PENDING_APPROVAL for a fresh
      // review, exactly like a placement whose creative changed. Serving stops
      // immediately (serving requires a LIVE campaign).
      const reset = campaignEditReset(existing.status, true);
      if (reset) {
        data.status = reset;
        // The old approval no longer covers the edited campaign payload.
        data.approvedBy = null;
        data.approvedAt = null;
      }
      const camp = await db.$transaction(async (tx) => {
        const locked = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${existing.id}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const current = await tx.advertisingCampaign.findUnique({ where: { id: existing.id }, include: { placements: true } });
        if (!current) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const campaignChanged =
          current.status !== existing.status
          || current.name !== existing.name
          || current.startsAt?.getTime() !== existing.startsAt?.getTime()
          || current.endsAt?.getTime() !== existing.endsAt?.getTime()
          || current.budgetKobo !== existing.budgetKobo
          || current.pricingModel !== existing.pricingModel
          || current.cpmKobo !== existing.cpmKobo
          || current.cpcKobo !== existing.cpcKobo
          || current.targetingJson !== existing.targetingJson
          || current.notes !== existing.notes;
        if (campaignChanged) {
          throw new ApiError("CONFLICT", "Campaign changed while this edit was being saved. Reload and retry.", 409);
        }
        if (!(CAMPAIGN_EDITABLE_STATUSES as readonly string[]).includes(current.status)) {
          throw new ApiError("CONFLICT", "Campaign is no longer editable. Reload and retry.", 409);
        }
        if (pricingChanged) {
          const [impressions, clicks] = await Promise.all([
            tx.adImpression.count({ where: { campaignId: current.id } }),
            tx.adClickEvent.count({ where: { campaignId: current.id } }),
          ]);
          if (impressions > 0 || clicks > 0 || hasServingHistory(current.placements)) {
            throw new ApiError(
              "CONFLICT",
              "Pricing model and rates are immutable after the first impression or click. Create a new campaign to preserve the historical billing ledger.",
              409,
            );
          }
        }
        const updated = await tx.advertisingCampaign.update({ where: { id: current.id }, data });
        await auditInTx(tx, { actor: user, action: "CAMPAIGN_UPDATE", entityType: "AdvertisingCampaign", entityId: updated.id, before: { status: current.status }, after: { status: updated.status, fields: Object.keys(data) } });
        return updated;
      });
      return ok({ campaign: { id: camp.id, name: camp.name, status: camp.status, pricingModel: camp.pricingModel, cpmNaira: camp.cpmKobo === null ? null : camp.cpmKobo / 100, cpcNaira: camp.cpcKobo === null ? null : camp.cpcKobo / 100, budgetNaira: camp.budgetKobo === null ? null : camp.budgetKobo / 100, reReview: reset === "PENDING_APPROVAL" } });
    }

    if (action === "CREATE_PLACEMENT") {
      const user = await requirePermission(req, "advertising.write");
      const placementName = String(body.name ?? "").trim();
      if (!body.campaignId || !placementName) throw new ApiError("VALIDATION", "campaignId and a non-empty placement name are required");
      const campaign = await db.advertisingCampaign.findUnique({ where: { id: String(body.campaignId) } });
      if (!campaign) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
      if (["ENDED", "REJECTED"].includes(campaign.status)) {
        throw new ApiError("VALIDATION", `cannot add placements to a ${campaign.status} campaign`);
      }
      const surface = String(body.surface ?? "CAPTIVE_PORTAL");
      if (!["CAPTIVE_PORTAL", "CUSTOMER_APP", "SMS_FOOTER"].includes(surface)) {
        throw new ApiError("VALIDATION", "surface must be CAPTIVE_PORTAL, CUSTOMER_APP or SMS_FOOTER");
      }
      // New placements always land in PENDING_APPROVAL (FR-ADV-003 review):
      // creative content never reaches a public surface unreviewed. Approval
      // (PENDING_APPROVAL → ACTIVE) is a separate four-eyes action.
      if (body.status && String(body.status) !== "PENDING_APPROVAL") {
        throw new ApiError("VALIDATION", "new placements start as PENDING_APPROVAL — approve via SET_PLACEMENT_STATUS");
      }
      const weight = body.weight === undefined ? 1 : Number(body.weight);
      if (!Number.isInteger(weight) || weight < 1 || weight > 100) throw new ApiError("VALIDATION", "weight must be an integer 1..100");
      // Open-redirect guard: /api/ads/[id]/click 302s the public captive-portal
      // traffic to this URL — it must be a well-formed PUBLIC http(s) web
      // address, not a scheme trick (javascript:, data:) or an internal/metadata
      // host. Delegates to the shared DNS-resolving url-guard.
      let targetUrl: string | null = null;
      if (body.targetUrl) targetUrl = await guardPublicUrl(String(body.targetUrl).trim(), "targetUrl");
      let creativeImageUrl: string | null = null;
      if (body.creativeImageUrl) creativeImageUrl = await guardCreativeImageUrl(String(body.creativeImageUrl));
      const creativeTitle = sanitizeCreativeText(body.creativeTitle == null ? null : String(body.creativeTitle), CREATIVE_TITLE_MAX);
      const creativeBody = sanitizeCreativeText(body.creativeBody == null ? null : String(body.creativeBody), CREATIVE_BODY_MAX);
      const placement = await db.$transaction(async (tx) => {
        const locked = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${campaign.id}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const currentCampaign = await tx.advertisingCampaign.findUnique({ where: { id: campaign.id } });
        if (!currentCampaign || ["ENDED", "REJECTED"].includes(currentCampaign.status)) {
          throw new ApiError("CONFLICT", "Campaign is no longer accepting placements.", 409);
        }
        const created = await tx.advertisementPlacement.create({
          data: {
            campaignId: currentCampaign.id,
            name: placementName,
            surface, status: "PENDING_APPROVAL", targetUrl,
            creativeTitle, creativeBody, creativeImageUrl,
            weight,
            note: body.note ? sanitizeCreativeText(String(body.note), 500) : null,
            createdBy: user.userId, // four-eyes base: the author can never approve this creative
          },
        });
        await auditInTx(tx, { actor: user, action: "PLACEMENT_CREATE", entityType: "AdvertisementPlacement", entityId: created.id, after: { name: created.name, surface, campaign: currentCampaign.name } });
        return created;
      });
      return ok({
        placement: { id: placement.id, name: placement.name },
        // Tracking URLs the advertiser portal/captive portal will embed (FR-ADV-004)
        serveUrl: `/api/ads/${placement.id}`,
        clickUrl: placement.targetUrl ? `/api/ads/${placement.id}/click` : null,
      }, 201);
    }

    if (action === "SET_PLACEMENT_STATUS") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.placementId) throw new ApiError("VALIDATION", "placementId is required");
      const status = String(body.status ?? "");
      const existing = await db.advertisementPlacement.findUnique({
        where: { id: String(body.placementId) },
        include: { campaign: { select: { id: true, status: true } } },
      });
      if (!existing) throw new ApiError("NOT_FOUND", "Placement not found", 404);
      if (!Object.prototype.hasOwnProperty.call(PLACEMENT_TRANSITIONS, status)) {
        throw new ApiError("VALIDATION", `status must be one of ${Object.keys(PLACEMENT_TRANSITIONS).join(", ")}`);
      }
      if (!isLegalPlacementTransition(existing.status, status)) {
        throw new ApiError("VALIDATION", `illegal placement transition ${existing.status} -> ${status} — allowed: ${(PLACEMENT_TRANSITIONS[existing.status] ?? []).join(", ") || "none"}`);
      }
      if (status === "ACTIVE" && ["ENDED", "REJECTED"].includes(existing.campaign.status)) {
        throw new ApiError("CONFLICT", `cannot activate a placement under a ${existing.campaign.status} campaign`, 409);
      }
      // FOUR-EYES (BR-042): approving a creative onto a public surface is
      // approval-grade — the creative's author can never approve their own
      // placement (legacy "system" rows are exempt, same as campaigns).
      if (isApprovalGradePlacementTransition(existing.status, status) && existing.createdBy && existing.createdBy !== "system" && existing.createdBy === user.userId) {
        throw new ApiError("CONFLICT", "SELF_APPROVAL_FORBIDDEN — the placement author cannot approve their own creative (four-eyes). Have a second advertising reviewer (e.g. a MARKETING_MANAGER) approve it, or sign in as one.", 409);
      }
      // Serving honesty: a placement with no surviving creative text can
      // never serve — approving one would just flip a dead row to ACTIVE.
      if (isApprovalGradePlacementTransition(existing.status, status) && !hasCreativeText(existing.creativeTitle, existing.creativeBody)) {
        throw new ApiError("VALIDATION", "placement has no creative text — add the title/body before approving, otherwise it would serve nothing");
      }
      const data: Record<string, unknown> = { status };
      if (isApprovalGradePlacementTransition(existing.status, status)) {
        data.approvedBy = user.userId; // four-eyes stamp: who waved this creative through
        data.approvedAt = new Date();
      }
      const placement = await db.$transaction(async (tx) => {
        // Keep the same campaign → placement lock order as creative edits and
        // billable events so a terminal campaign transition cannot race approval.
        const campaignLock = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${existing.campaignId}`;
        if (campaignLock === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const placementLock = await tx.$executeRaw`UPDATE "AdvertisementPlacement" SET "name" = "name" WHERE "id" = ${existing.id} AND "campaignId" = ${existing.campaignId}`;
        if (placementLock === 0) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        const current = await tx.advertisementPlacement.findUnique({
          where: { id: existing.id },
          include: { campaign: { select: { id: true, status: true } } },
        });
        if (!current) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        if (JSON.stringify(current) !== JSON.stringify(existing)) {
          throw new ApiError("CONFLICT", "Placement or campaign changed while its status was being updated. Reload and retry.", 409);
        }
        if (status === "ACTIVE" && ["ENDED", "REJECTED"].includes(current.campaign.status)) {
          throw new ApiError("CONFLICT", `cannot activate a placement under a ${current.campaign.status} campaign`, 409);
        }
        const updated = await tx.advertisementPlacement.update({ where: { id: current.id }, data });
        await auditInTx(tx, { actor: user, action: "PLACEMENT_STATUS", entityType: "AdvertisementPlacement", entityId: updated.id, before: { status: current.status }, after: { status: updated.status } });
        return updated;
      });
      return ok({ placement: { id: placement.id, status: placement.status } });
    }

    if (action === "UPDATE_PLACEMENT") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.placementId) throw new ApiError("VALIDATION", "placementId is required");
      const existing = await db.advertisementPlacement.findUnique({
        where: { id: String(body.placementId) },
        include: { campaign: { select: { id: true, name: true, status: true } } },
      });
      if (!existing) throw new ApiError("NOT_FOUND", "Placement not found", 404);
      // Content freezes once its campaign is LIVE or closed — pause the
      // campaign first, edit, then the resume (PAUSED → LIVE) re-enters
      // four-eyes review. ENDED/REJECTED campaigns never accept edits.
      if (!(PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes(existing.campaign.status)) {
        throw new ApiError("VALIDATION", `placements of a ${existing.campaign.status} campaign cannot be edited — pause the campaign first`);
      }
      let contentChanged = false;
      const data: Record<string, unknown> = {};
      if (body.surface !== undefined) {
        const surface = String(body.surface);
        if (!AD_SURFACES.includes(surface as never)) {
          throw new ApiError("VALIDATION", `surface must be one of ${AD_SURFACES.join(", ")}`);
        }
        if (surface !== existing.surface) {
          data.surface = surface;
          contentChanged = true;
        }
      }
      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name) throw new ApiError("VALIDATION", "name cannot be empty");
        data.name = name;
      }
      if (body.weight !== undefined) {
        const weight = Number(body.weight);
        if (!Number.isInteger(weight) || weight < 1 || weight > 100) throw new ApiError("VALIDATION", "weight must be an integer 1..100");
        data.weight = weight;
      }
      if (body.note !== undefined) data.note = body.note === null ? null : sanitizeCreativeText(String(body.note), 500);
      if (body.creativeTitle !== undefined) { data.creativeTitle = sanitizeCreativeText(body.creativeTitle == null ? null : String(body.creativeTitle), CREATIVE_TITLE_MAX); contentChanged = true; }
      if (body.creativeBody !== undefined) { data.creativeBody = sanitizeCreativeText(body.creativeBody == null ? null : String(body.creativeBody), CREATIVE_BODY_MAX); contentChanged = true; }
      if (body.creativeImageUrl !== undefined) {
        data.creativeImageUrl = body.creativeImageUrl === null || body.creativeImageUrl === "" ? null : await guardCreativeImageUrl(String(body.creativeImageUrl));
        contentChanged = true;
      }
      if (body.targetUrl !== undefined) {
        data.targetUrl = body.targetUrl === null || body.targetUrl === "" ? null : await guardPublicUrl(String(body.targetUrl).trim(), "targetUrl");
        contentChanged = true;
      }
      // Any change to what the public sees invalidates a prior approval —
      // reviewed content goes back to PENDING_APPROVAL for a fresh review.
      if (contentChanged && existing.status !== "PENDING_APPROVAL") {
        data.status = "PENDING_APPROVAL";
        // Remove stale approval stamps; a second reviewer must approve the
        // exact new creative before it can return to ACTIVE.
        data.approvedBy = null;
        data.approvedAt = null;
      }
      if (!Object.keys(data).length) throw new ApiError("VALIDATION", "nothing to update");
      const placement = await db.$transaction(async (tx) => {
        // Match the billable writer's parent-to-child lock order. This prevents
        // campaign resume/pause and creative edits from racing each other.
        const campaignLock = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${existing.campaignId}`;
        if (campaignLock === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const placementLock = await tx.$executeRaw`UPDATE "AdvertisementPlacement" SET "name" = "name" WHERE "id" = ${existing.id} AND "campaignId" = ${existing.campaignId}`;
        if (placementLock === 0) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        const current = await tx.advertisementPlacement.findUnique({
          where: { id: existing.id },
          include: { campaign: { select: { id: true, name: true, status: true } } },
        });
        if (!current) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        if (JSON.stringify(current) !== JSON.stringify(existing)) {
          throw new ApiError("CONFLICT", "Placement or campaign changed while this edit was being saved. Reload and retry.", 409);
        }
        if (!(PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes(current.campaign.status)) {
          throw new ApiError("CONFLICT", "Campaign is no longer editable. Pause it and reload before editing the placement.", 409);
        }
        const updated = await tx.advertisementPlacement.update({ where: { id: current.id }, data });
        await auditInTx(tx, { actor: user, action: "PLACEMENT_UPDATE", entityType: "AdvertisementPlacement", entityId: updated.id, before: { status: current.status }, after: { status: updated.status, contentChanged, campaign: current.campaign.name } });
        return updated;
      });
      return ok({ placement: { id: placement.id, status: placement.status, reReview: contentChanged && existing.status !== "PENDING_APPROVAL" } });
    }

    if (action === "SET_STATUS") {
      const user = await requirePermission(req, "advertising.write");
      const status = String(body.status ?? "");
      if (!body.campaignId) throw new ApiError("VALIDATION", "campaignId is required");
      const existing = await db.advertisingCampaign.findUnique({
        where: { id: String(body.campaignId) },
        include: { placements: { select: { creativeTitle: true, creativeBody: true } } },
      });
      if (!existing) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
      if (!Object.prototype.hasOwnProperty.call(CAMPAIGN_TRANSITIONS, status)) {
        throw new ApiError("VALIDATION", `status must be one of ${Object.keys(CAMPAIGN_TRANSITIONS).join(", ")}`);
      }
      if (!isLegalTransition(existing.status, status)) {
        throw new ApiError("VALIDATION", `illegal transition ${existing.status} -> ${status} — allowed: ${(CAMPAIGN_TRANSITIONS[existing.status as keyof typeof CAMPAIGN_TRANSITIONS] ?? []).join(", ") || "none"}`);
      }
      // FOUR-EYES (BR-042): approval-grade transitions (-> APPROVED, -> LIVE)
      // must come from a different staff member than the campaign creator.
      if (isApprovalGradeTransition(status) && existing.createdBy && existing.createdBy !== "system" && existing.createdBy === user.userId) {
        throw new ApiError("CONFLICT", "SELF_APPROVAL_FORBIDDEN — the campaign creator cannot approve or go-live their own campaign (four-eyes). Have a second advertising reviewer (e.g. a MARKETING_MANAGER) approve it, or sign in as one.", 409);
      }
      if (status === "LIVE") {
        const spend = derivedSpendKobo(existing, await db.advertisementPlacement.findMany({ where: { campaignId: existing.id } }));
        if (existing.budgetKobo !== null && spend >= existing.budgetKobo) {
          throw new ApiError("VALIDATION", "budget is already exhausted — raise the budget before going live");
        }
      }
      // Content-readiness (FR-ADV-003): an approved campaign with no creative
      // placement would serve nothing — the honesty gate filters every
      // placement — so approval is refused until a reviewable creative exists.
      if (status === "APPROVED") {
        const blockers = campaignContentBlockers(existing.placements);
        if (blockers.length) throw new ApiError("VALIDATION", blockers.join("; "));
      }
      const data: Record<string, unknown> = { status };
      if (status === "APPROVED") {
        data.approvedBy = user.userId; // four-eyes stamp: who approved it
        data.approvedAt = new Date();
      }
      if (status === "REJECTED" && body.reviewNote) {
        data.notes = sanitizeCreativeText(String(body.reviewNote), 500);
      }
      const camp = await db.$transaction(async (tx) => {
        const locked = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${existing.id}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const current = await tx.advertisingCampaign.findUnique({
          where: { id: existing.id },
          include: { placements: { select: { creativeTitle: true, creativeBody: true } } },
        });
        if (!current) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        if (current.status !== existing.status || current.createdBy !== existing.createdBy) {
          throw new ApiError("CONFLICT", "Campaign changed while its status was being updated. Reload and retry.", 409);
        }
        if (!isLegalTransition(current.status, status)) {
          throw new ApiError("CONFLICT", "Campaign status changed; reload before applying this transition.", 409);
        }
        if (isApprovalGradeTransition(status) && current.createdBy && current.createdBy !== "system" && current.createdBy === user.userId) {
          throw new ApiError("CONFLICT", "SELF_APPROVAL_FORBIDDEN — the campaign creator cannot approve or go-live their own campaign.", 409);
        }
        if (status === "LIVE") {
          const freshPlacements = await tx.advertisementPlacement.findMany({ where: { campaignId: current.id } });
          const freshSpend = derivedSpendKobo(current, freshPlacements);
          if (current.budgetKobo !== null && freshSpend >= current.budgetKobo) {
            throw new ApiError("VALIDATION", "budget is already exhausted — raise the budget before going live");
          }
        }
        if (status === "APPROVED") {
          const blockers = campaignContentBlockers(current.placements);
          if (blockers.length) throw new ApiError("VALIDATION", blockers.join("; "));
        }
        const updated = await tx.advertisingCampaign.update({ where: { id: current.id }, data });
        await auditInTx(tx, { actor: user, action: "CAMPAIGN_STATUS", entityType: "AdvertisingCampaign", entityId: updated.id, before: { status: current.status }, after: { status: updated.status } });
        return updated;
      });
      return ok({ campaign: { id: camp.id, name: camp.name, status: camp.status, pricingModel: camp.pricingModel, cpmNaira: camp.cpmKobo === null ? null : camp.cpmKobo / 100, cpcNaira: camp.cpcKobo === null ? null : camp.cpcKobo / 100, budgetNaira: camp.budgetKobo === null ? null : camp.budgetKobo / 100 } });
    }

    if (action === "DELETE_ADVERTISER") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.advertiserId) throw new ApiError("VALIDATION", "advertiserId is required");
      const deleted = await db.$transaction(async (tx) => {
        const advertiserId = String(body.advertiserId);
        const locked = await tx.$executeRaw`UPDATE "Advertiser" SET "name" = "name" WHERE "id" = ${advertiserId}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
        const existing = await tx.advertiser.findUnique({
          where: { id: advertiserId },
          include: { campaigns: { select: { id: true } } },
        });
        if (!existing) throw new ApiError("NOT_FOUND", "Advertiser not found", 404);
        const blockers = advertiserDeleteBlockers(existing.campaigns.length);
        if (blockers.length) throw new ApiError("VALIDATION", blockers.join("; "));
        await tx.advertiser.delete({ where: { id: existing.id } });
        await auditInTx(tx, { actor: user, action: "ADVERTISER_DELETE", entityType: "Advertiser", entityId: existing.id, before: { name: existing.name, status: existing.status, contactEmail: existing.contactEmail } });
        return existing.id;
      });
      return ok({ deleted });
    }

    if (action === "DELETE_CAMPAIGN") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.campaignId) throw new ApiError("VALIDATION", "campaignId is required");
      const deleted = await db.$transaction(async (tx) => {
        const campaignId = String(body.campaignId);
        const locked = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${campaignId}`;
        if (locked === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const existing = await tx.advertisingCampaign.findUnique({
          where: { id: campaignId },
          include: { placements: { select: { id: true } } },
        });
        if (!existing) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const blockers = campaignDeleteBlockers(existing.status, existing.placements.length);
        if (blockers.length) throw new ApiError("VALIDATION", blockers.join("; "));
        await tx.advertisingCampaign.delete({ where: { id: existing.id } });
        await auditInTx(tx, { actor: user, action: "CAMPAIGN_DELETE", entityType: "AdvertisingCampaign", entityId: existing.id, before: { name: existing.name, status: existing.status, advertiserId: existing.advertiserId } });
        return existing.id;
      });
      return ok({ deleted });
    }

    if (action === "DELETE_PLACEMENT") {
      const user = await requirePermission(req, "advertising.write");
      if (!body.placementId) throw new ApiError("VALIDATION", "placementId is required");
      const deleted = await db.$transaction(async (tx) => {
        const placementId = String(body.placementId);
        const reference = await tx.advertisementPlacement.findUnique({ where: { id: placementId }, select: { campaignId: true } });
        if (!reference) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        const campaignLock = await tx.$executeRaw`UPDATE "AdvertisingCampaign" SET "name" = "name" WHERE "id" = ${reference.campaignId}`;
        if (campaignLock === 0) throw new ApiError("NOT_FOUND", "Campaign not found", 404);
        const placementLock = await tx.$executeRaw`UPDATE "AdvertisementPlacement" SET "name" = "name" WHERE "id" = ${placementId} AND "campaignId" = ${reference.campaignId}`;
        if (placementLock === 0) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        const existing = await tx.advertisementPlacement.findUnique({
          where: { id: placementId },
          include: { campaign: { select: { id: true, name: true, status: true } } },
        });
        if (!existing) throw new ApiError("NOT_FOUND", "Placement not found", 404);
        const [impressionEvents, clickEvents] = await Promise.all([
          tx.adImpression.count({ where: { placementId: existing.id } }),
          tx.adClickEvent.count({ where: { placementId: existing.id } }),
        ]);
        if (impressionEvents > 0 || clickEvents > 0) {
          throw new ApiError("VALIDATION", `placement carries immutable serving history (${impressionEvents} impression event(s), ${clickEvents} click event(s))`);
        }
        const blockers = placementDeleteBlockers(existing.status, existing.campaign.status, existing.impressions, existing.clicks);
        if (blockers.length) throw new ApiError("VALIDATION", blockers.join("; "));
        await tx.advertisementPlacement.delete({ where: { id: existing.id } });
        await auditInTx(tx, { actor: user, action: "PLACEMENT_DELETE", entityType: "AdvertisementPlacement", entityId: existing.id, before: { name: existing.name, surface: existing.surface, campaign: existing.campaign.name, impressions: existing.impressions, clicks: existing.clicks } });
        return existing.id;
      });
      return ok({ deleted });
    }

    throw new ApiError("VALIDATION", `Unknown action '${action}'`);
  });
}
