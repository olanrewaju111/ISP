// Unit tests for src/lib/advertising.ts — pure helpers, no DB / no server.
// Covers BR-042 Stage-8 closure: lifecycle transitions, four-eyes grades,
// targeting matching, effective windows, CPM/CPC spend + budget math,
// anonymised viewer hashes (daily rotation), creative sanitisation.
import { describe, test, expect } from "bun:test";
import {
  isLegalTransition, isApprovalGradeTransition,
  validateTargeting, parseTargeting, targetingMatches,
  withinEffectiveWindow, parseCampaignDate,
  derivedSpendKobo, budgetAllowsNextEvent, hasServingHistory, reconcileCampaignSpend,
  daySalt, viewerHashOf,
  sanitizeCreativeText,
  CAMPAIGN_EDITABLE_STATUSES, campaignEditReset,
  advertiserDeleteBlockers, campaignDeleteBlockers, placementDeleteBlockers,
} from "../../../src/lib/advertising";

describe("campaign lifecycle", () => {
  test("legal transitions are accepted", () => {
    expect(isLegalTransition("PENDING_APPROVAL", "APPROVED")).toBe(true);
    expect(isLegalTransition("PENDING_APPROVAL", "REJECTED")).toBe(true);
    expect(isLegalTransition("APPROVED", "LIVE")).toBe(true);
    expect(isLegalTransition("LIVE", "PAUSED")).toBe(true);
    expect(isLegalTransition("PAUSED", "LIVE")).toBe(true);
    expect(isLegalTransition("LIVE", "ENDED")).toBe(true);
    expect(isLegalTransition("PAUSED", "ENDED")).toBe(true);
  });
  test("illegal shortcuts are refused (approval workflow, FR-ADV-003)", () => {
    expect(isLegalTransition("PENDING_APPROVAL", "LIVE")).toBe(false);
    expect(isLegalTransition("DRAFT", "LIVE")).toBe(false);
    expect(isLegalTransition("REJECTED", "APPROVED")).toBe(false);
    expect(isLegalTransition("ENDED", "LIVE")).toBe(false);
    expect(isLegalTransition("LIVE", "APPROVED")).toBe(false);
  });
  test("ENDED is terminal; a rejected campaign can only return to review via resubmission", () => {
    expect(isLegalTransition("ENDED", "ENDED")).toBe(false);
    expect(isLegalTransition("REJECTED", "PENDING_APPROVAL")).toBe(true);
    expect(isLegalTransition("REJECTED", "LIVE")).toBe(false);
  });
  test("only APPROVED/LIVE are approval-grade (four-eyes scope)", () => {
    expect(isApprovalGradeTransition("APPROVED")).toBe(true);
    expect(isApprovalGradeTransition("LIVE")).toBe(true);
    expect(isApprovalGradeTransition("REJECTED")).toBe(false);
    expect(isApprovalGradeTransition("ENDED")).toBe(false);
    expect(isApprovalGradeTransition("PAUSED")).toBe(false);
  });
});

describe("targeting", () => {
  test("validateTargeting accepts known enums and de-duplicates", () => {
    const v = validateTargeting({ customerTypes: ["RESIDENTIAL", "RESIDENTIAL"], productCategories: ["FIXED_DATA"] });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.customerTypes).toEqual(["RESIDENTIAL"]);
      expect(v.value.productCategories).toEqual(["FIXED_DATA"]);
    }
  });
  test("validateTargeting rejects unknown enum values and non-arrays", () => {
    expect(validateTargeting({ customerTypes: ["MARTIANS"] }).ok).toBe(false);
    expect(validateTargeting({ productCategories: ["FIXED_DATA", 3] }).ok).toBe(false);
    expect(validateTargeting({ customerTypes: "RESIDENTIAL" }).ok).toBe(false);
    expect(validateTargeting([1, 2]).ok).toBe(false);
    expect(validateTargeting("x").ok).toBe(false);
  });
  test("parseTargeting returns {} for null/garbage JSON", () => {
    expect(parseTargeting(null)).toEqual({});
    expect(parseTargeting(undefined)).toEqual({});
    expect(parseTargeting("not json")).toEqual({});
    expect(parseTargeting('{"customerTypes":["SME"]}')).toEqual({ customerTypes: ["SME"] });
  });
  test("empty targeting matches every viewer", () => {
    expect(targetingMatches({}, { customerType: "RESIDENTIAL", productCategories: ["UNLIMITED"] })).toBe(true);
    expect(targetingMatches({}, {})).toBe(true);
  });
  test("customerTypes must intersect the viewer type", () => {
    const t = { customerTypes: ["SME"] };
    expect(targetingMatches(t, { customerType: "SME" })).toBe(true);
    expect(targetingMatches(t, { customerType: "RESIDENTIAL" })).toBe(false);
    expect(targetingMatches(t, {})).toBe(false);
  });
  test("productCategories must intersect the viewer's active plan categories", () => {
    const t = { productCategories: ["FIXED_DATA", "HYBRID"] };
    expect(targetingMatches(t, { productCategories: ["UNLIMITED", "FIXED_DATA"] })).toBe(true);
    expect(targetingMatches(t, { productCategories: ["UNLIMITED"] })).toBe(false);
    expect(targetingMatches(t, { productCategories: [] })).toBe(false);
  });
  test("both dimensions present = both must match", () => {
    const t = { customerTypes: ["SME"], productCategories: ["FIXED_DATA"] };
    expect(targetingMatches(t, { customerType: "SME", productCategories: ["FIXED_DATA"] })).toBe(true);
    expect(targetingMatches(t, { customerType: "SME", productCategories: ["UNLIMITED"] })).toBe(false);
    expect(targetingMatches(t, { customerType: "RESIDENTIAL", productCategories: ["FIXED_DATA"] })).toBe(false);
  });
});

describe("campaign date input boundaries", () => {
  test("date-only start is inclusive at UTC midnight", () => {
    expect(parseCampaignDate("2026-12-23", "start")?.toISOString()).toBe("2026-12-23T00:00:00.000Z");
  });
  test("date-only end includes the selected calendar day", () => {
    expect(parseCampaignDate("2026-12-23", "end")?.toISOString()).toBe("2026-12-24T00:00:00.000Z");
  });
  test("ISO timestamps retain their exact instant", () => {
    expect(parseCampaignDate("2026-12-23T14:30:00.000Z", "end")?.toISOString()).toBe("2026-12-23T14:30:00.000Z");
  });
  test("empty and invalid values are handled without throwing", () => {
    expect(parseCampaignDate(null, "start")).toBeNull();
    expect(Number.isNaN(parseCampaignDate("not-a-date", "end")?.getTime())).toBe(true);
    expect(Number.isNaN(parseCampaignDate("2026-02-31", "end")?.getTime())).toBe(true);
    expect(parseCampaignDate("2024-02-29", "end")?.toISOString()).toBe("2024-03-01T00:00:00.000Z");
  });
});

describe("effective window (FR-ADV-002)", () => {
  const now = new Date("2026-11-19T12:00:00Z");
  const h = (n: number) => new Date(now.getTime() + n * 3600_000);
  test("null/null is always in-window", () => {
    expect(withinEffectiveWindow(null, null, now)).toBe(true);
  });
  test("startsAt gates early serving, endsAt gates late serving", () => {
    expect(withinEffectiveWindow(h(1), null, now)).toBe(false);
    expect(withinEffectiveWindow(h(-1), null, now)).toBe(true);
    expect(withinEffectiveWindow(null, h(-1), now)).toBe(false);
    expect(withinEffectiveWindow(null, h(1), now)).toBe(true);
    expect(withinEffectiveWindow(h(-2), h(-1), now)).toBe(false);
    expect(withinEffectiveWindow(h(-2), h(2), now)).toBe(true);
  });
  test("endsAt is exclusive (campaign ends exactly at the boundary)", () => {
    expect(withinEffectiveWindow(null, now, now)).toBe(false);
  });
});

describe("spend + budget math (billing)", () => {
  const cpmCamp = { pricingModel: "CPM", cpmKobo: 2500, cpcKobo: null, budgetKobo: 10_000 };
  const cpcCamp = { pricingModel: "CPC", cpmKobo: null, cpcKobo: 300, budgetKobo: 900 };
  test("CPM spend accrues pro-rata and is exact at whole thousands", () => {
    expect(derivedSpendKobo(cpmCamp, [{ impressions: 999, clicks: 0 }])).toBe(2497);
    expect(derivedSpendKobo(cpmCamp, [{ impressions: 1000, clicks: 0 }])).toBe(2500);
    expect(derivedSpendKobo(cpmCamp, [{ impressions: 1500, clicks: 0 }])).toBe(3750);
    // multiple placements sum before flooring
    expect(derivedSpendKobo(cpmCamp, [{ impressions: 600, clicks: 0 }, { impressions: 400, clicks: 0 }])).toBe(2500);
  });
  test("CPC spend is exact per click", () => {
    expect(derivedSpendKobo(cpcCamp, [{ impressions: 0, clicks: 3 }])).toBe(900);
    expect(derivedSpendKobo(cpcCamp, [{ impressions: 5000, clicks: 1 }])).toBe(300);
  });
  test("billing reconciliation matches event ledger and placement counters", () => {
    const cpm = reconcileCampaignSpend(cpmCamp, [{ impressions: 1000, clicks: 2 }], 1000, 2, 0);
    expect(cpm.status).toBe("RECONCILED");
    expect(cpm.eventSpendKobo).toBe(2500);
    const cpc = reconcileCampaignSpend(cpcCamp, [{ impressions: 10, clicks: 2 }], 10, 2, 600);
    expect(cpc.status).toBe("RECONCILED");
    expect(cpc.eventSpendKobo).toBe(600);
  });
  test("billing reconciliation flags counter drift and CPC rate-history mismatch", () => {
    const drift = reconcileCampaignSpend(cpcCamp, [{ impressions: 0, clicks: 3 }], 0, 2, 600);
    expect(drift.status).toBe("MISMATCH");
    const repriced = reconcileCampaignSpend(cpcCamp, [{ impressions: 0, clicks: 3 }], 0, 3, 450);
    expect(repriced.status).toBe("MISMATCH");
    expect(repriced.eventSpendKobo).toBe(450);
  });
  test("CPM budget gate: the 1000th impression fits, 4000th (beyond cap) does not", () => {
    expect(budgetAllowsNextEvent(cpmCamp, [{ impressions: 999, clicks: 0 }], "IMPRESSION")).toBe(true);
    expect(budgetAllowsNextEvent(cpmCamp, [{ impressions: 1000, clicks: 0 }], "IMPRESSION")).toBe(true);
    // budget 10000 kobo = 4 full thousands at 2500/1000 → impressions 0..3999 serve
    expect(budgetAllowsNextEvent(cpmCamp, [{ impressions: 3999, clicks: 0 }], "IMPRESSION")).toBe(true);
    expect(budgetAllowsNextEvent(cpmCamp, [{ impressions: 4000, clicks: 0 }], "IMPRESSION")).toBe(false);
  });
  test("serving history freezes pricing changes to preserve historical accrual", () => {
    expect(hasServingHistory([{ impressions: 0, clicks: 0 }])).toBe(false);
    expect(hasServingHistory([{ impressions: 1, clicks: 0 }])).toBe(true);
    expect(hasServingHistory([{ impressions: 0, clicks: 1 }])).toBe(true);
    expect(hasServingHistory([{ impressions: 0, clicks: 0 }, { impressions: 0, clicks: 2 }])).toBe(true);
  });
  test("CPC budget gate: clicks allowed while spend + rate <= budget", () => {
    expect(budgetAllowsNextEvent(cpcCamp, [{ impressions: 0, clicks: 2 }], "CLICK")).toBe(true);
    expect(budgetAllowsNextEvent(cpcCamp, [{ impressions: 0, clicks: 3 }], "CLICK")).toBe(false);
    expect(budgetAllowsNextEvent(cpcCamp, [{ impressions: 0, clicks: 3 }], "IMPRESSION")).toBe(true);
  });
  test("null budget is uncapped in both models", () => {
    const uncapped = { pricingModel: "CPC", cpmKobo: null, cpcKobo: 500, budgetKobo: null };
    expect(budgetAllowsNextEvent(uncapped as any, [{ impressions: 0, clicks: 99_999 }], "CLICK")).toBe(true);
    expect(derivedSpendKobo(uncapped, [{ impressions: 0, clicks: 99_999 }])).toBe(49_999_500);
  });
  test("negative/absurd counters cannot inflate spend", () => {
    expect(derivedSpendKobo(cpmCamp, [{ impressions: -500, clicks: 0 }, { impressions: 1200, clicks: 0 }])).toBe(3000);
    expect(derivedSpendKobo(cpmCamp, [{ impressions: -1, clicks: 0 }])).toBe(0);
  });
});

describe("anonymised viewer hash (BR-042 privacy)", () => {
  const d1 = new Date("2026-11-19T10:00:00Z");
  const d2 = new Date("2026-11-20T10:00:00Z");
  test("stable within a day, different across days (unlinkability)", () => {
    expect(viewerHashOf("10.1.2.3", d1)).toBe(viewerHashOf("10.1.2.3", d1));
    expect(viewerHashOf("10.1.2.3", d1)).not.toBe(viewerHashOf("10.1.2.3", d2));
  });
  test("different IPs hash differently; output is 16 hex chars", () => {
    const a = viewerHashOf("10.1.2.3", d1);
    const b = viewerHashOf("10.1.2.4", d1);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
  test("daySalt rotates per UTC day and is hex", () => {
    expect(daySalt(d1)).not.toBe(daySalt(d2));
    expect(daySalt(d1)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("creative sanitiser", () => {
  test("strips angle brackets and control characters, caps length", () => {
    expect(sanitizeCreativeText("<script>alert(1)</script>Boom", 280)).toBe("scriptalert(1)/scriptBoom");
    expect(sanitizeCreativeText("Line1\nLine2\tTab", 280)).toBe("Line1 Line2 Tab");
    expect(sanitizeCreativeText("x".repeat(400), 120)).toBe("x".repeat(120));
  });
  test("null/empty/whitespace collapse to null", () => {
    expect(sanitizeCreativeText(null, 120)).toBeNull();
    expect(sanitizeCreativeText("", 120)).toBeNull();
    expect(sanitizeCreativeText("   <>  ", 120)).toBeNull();
  });
});

// §43 — publicHttpUrlOrNull (src/lib/ad-serving.ts): the strip-to-plain-http
// guard every serve path applies before a creative URL reaches a browser.
// Write-time validation guards new rows, but legacy rows predate the guard —
// this is the last line between a poisoned creative and a browser-side
// fetch / open redirect from the public portal.
import { publicHttpUrlOrNull } from "../../../src/lib/ad-serving";

describe("publicHttpUrlOrNull (§43 creative URL guard)", () => {
  test("plain http(s) URLs pass through", () => {
    expect(publicHttpUrlOrNull("https://cdn.example.com/banner.png")).toBe("https://cdn.example.com/banner.png");
    expect(publicHttpUrlOrNull("http://ads.example.com/camp")).toBe("http://ads.example.com/camp");
    expect(publicHttpUrlOrNull("HTTPS://EXAMPLE.COM/BIG.PNG")).toBe("HTTPS://EXAMPLE.COM/BIG.PNG");
  });
  test("surrounding whitespace is trimmed", () => {
    expect(publicHttpUrlOrNull("  https://cdn.example.com/x.png  ")).toBe("https://cdn.example.com/x.png");
  });
  test("dangerous schemes are stripped", () => {
    expect(publicHttpUrlOrNull("javascript:alert(1)")).toBeNull();
    expect(publicHttpUrlOrNull("data:image/svg+xml;base64,AAAA")).toBeNull();
    expect(publicHttpUrlOrNull("vbscript:msgbox")).toBeNull();
    expect(publicHttpUrlOrNull("file:///etc/passwd")).toBeNull();
  });
  test("protocol-relative and relative forms are stripped", () => {
    expect(publicHttpUrlOrNull("//evil.example.com/pixel.gif")).toBeNull();
    expect(publicHttpUrlOrNull("/api/ads/local")).toBeNull();
    expect(publicHttpUrlOrNull("cdn.example.com/banner.png")).toBeNull();
  });
  test("null / empty / blank input is null", () => {
    expect(publicHttpUrlOrNull(null)).toBeNull();
    expect(publicHttpUrlOrNull(undefined)).toBeNull();
    expect(publicHttpUrlOrNull("")).toBeNull();
    expect(publicHttpUrlOrNull("   ")).toBeNull();
  });
  test("overly long URLs are truncated to the 512 cap (scheme still governs safety)", () => {
    const v = publicHttpUrlOrNull(`https://x.example/${"a".repeat(600)}`);
    expect(v).not.toBeNull();
    expect(v!.length).toBe(512);
    expect(v!.startsWith("https://")).toBe(true);
    expect(publicHttpUrlOrNull(`https://x.example/${"a".repeat(400)}`)!.length).toBe(418);
  });
});

// 2026-11-29 advert-visibility fix — hasCreativeText is the serving-honesty
// gate shared by the CAPTIVE_PORTAL slot (pickCaptivePlacement) and the
// CUSTOMER_APP slot (/api/ads/serve): a placement with NO creative text must
// never serve, because the banner title falls back to the internal placement
// name and the walk-in/customer sees a bare internal label instead of an advert.
import { hasCreativeText } from "../../../src/lib/advertising";

describe("hasCreativeText (advert serving honesty gate)", () => {
  test("a placement with neither title nor body is NOT servable", () => {
    expect(hasCreativeText(null, null)).toBe(false);
    expect(hasCreativeText(undefined, undefined)).toBe(false);
    expect(hasCreativeText("", "")).toBe(false);
    expect(hasCreativeText("   ", "  <>  ")).toBe(false); // whitespace/markup-only collapses to null
  });
  test("a placement with any surviving creative text IS servable", () => {
    expect(hasCreativeText("December Gadget Fair", null)).toBe(true);
    expect(hasCreativeText(null, "Up to 40% off routers this December.")).toBe(true);
    expect(hasCreativeText("Go live", "cloud 9")).toBe(true);
    expect(hasCreativeText("  padded title  ", null)).toBe(true);
  });
  test("control chars and markup alone do NOT count as creative text", () => {
    expect(hasCreativeText("\n\t", "<>")).toBe(false);
    expect(hasCreativeText("\u0000\u0007", "\u001f")).toBe(false); // control chars strip to spaces, then collapse
  });
});

// ---------------------------------------------------------------------------
// 2026-11-29 approval-flow completion (advertiser / placement / campaign) —
// transition state machines + approval-grade classification + content
// readiness. Pure-function tests; the route layer wires them to the API.
// ---------------------------------------------------------------------------
import {
  isLegalAdvertiserTransition, ADVERTISER_TRANSITIONS,
  isLegalPlacementTransition, PLACEMENT_TRANSITIONS, isApprovalGradePlacementTransition,
  campaignContentBlockers, PLACEMENT_EDITABLE_CAMPAIGN_STATUSES,
} from "../../../src/lib/advertising";

describe("advertiser lifecycle transitions", () => {
  test("activation PROSPECT -> ACTIVE is legal (the advertiser approval step)", () => {
    expect(isLegalAdvertiserTransition("PROSPECT", "ACTIVE")).toBe(true);
    expect(isLegalAdvertiserTransition("PROSPECT", "TERMINATED")).toBe(true);
  });
  test("no teleporting: PROSPECT cannot jump to PAUSED, no resurrection of TERMINATED", () => {
    expect(isLegalAdvertiserTransition("PROSPECT", "PAUSED")).toBe(false);
    expect(isLegalAdvertiserTransition("TERMINATED", "ACTIVE")).toBe(false);
    expect(isLegalAdvertiserTransition("TERMINATED", "PROSPECT")).toBe(false);
    expect(ADVERTISER_TRANSITIONS["TERMINATED"]).toEqual([]);
  });
  test("ACTIVE <-> PAUSED round-trip is legal", () => {
    expect(isLegalAdvertiserTransition("ACTIVE", "PAUSED")).toBe(true);
    expect(isLegalAdvertiserTransition("PAUSED", "ACTIVE")).toBe(true);
    expect(isLegalAdvertiserTransition("ACTIVE", "PROSPECT")).toBe(false);
  });
});

describe("placement lifecycle transitions", () => {
  test("fresh placements start PENDING_APPROVAL; approval goes to ACTIVE, rejection to REJECTED", () => {
    expect(isLegalPlacementTransition("PENDING_APPROVAL", "ACTIVE")).toBe(true);
    expect(isLegalPlacementTransition("PENDING_APPROVAL", "REJECTED")).toBe(true);
    expect(isLegalPlacementTransition("PENDING_APPROVAL", "PAUSED")).toBe(false);
  });
  test("pause/resume of an approved placement is a management action, not a re-approval", () => {
    expect(isLegalPlacementTransition("ACTIVE", "PAUSED")).toBe(true);
    expect(isLegalPlacementTransition("PAUSED", "ACTIVE")).toBe(true);
    expect(isApprovalGradePlacementTransition("ACTIVE", "PAUSED")).toBe(false);
    expect(isApprovalGradePlacementTransition("PAUSED", "ACTIVE")).toBe(false);
  });
  test("only a fresh review decision (PENDING_APPROVAL -> ACTIVE) is approval-grade (four-eyes)", () => {
    expect(isApprovalGradePlacementTransition("PENDING_APPROVAL", "ACTIVE")).toBe(true);
    expect(isApprovalGradePlacementTransition("REJECTED", "ACTIVE")).toBe(false); // REJECTED is terminal
    expect(isLegalPlacementTransition("REJECTED", "ACTIVE")).toBe(false);
    expect(isLegalPlacementTransition("REJECTED", "PENDING_APPROVAL")).toBe(false);
  });
});

describe("campaign approval content-readiness blockers", () => {
  test("a campaign with no creative placement must not be approved (it would serve nothing)", () => {
    expect(campaignContentBlockers([]).length).toBe(1);
    expect(campaignContentBlockers([{ creativeTitle: null, creativeBody: null }]).length).toBe(1);
    expect(campaignContentBlockers([{ creativeTitle: "  ", creativeBody: "\u0000\u0007" }]).length).toBe(1); // control-chars collapse to null
  });
  test("one placement with surviving creative text unblocks approval", () => {
    expect(campaignContentBlockers([{ creativeTitle: "December Gadget Fair", creativeBody: null }])).toEqual([]);
    expect(campaignContentBlockers([
      { creativeTitle: null, creativeBody: null },
      { creativeTitle: null, creativeBody: "Up to 40% off routers." },
    ])).toEqual([]);
  });
  test("placement edits are frozen on LIVE campaigns and closed campaigns accept nothing", () => {
    expect((PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes("LIVE")).toBe(false);
    expect((PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes("ENDED")).toBe(false);
    expect((PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes("REJECTED")).toBe(false);
    expect((PLACEMENT_EDITABLE_CAMPAIGN_STATUSES as readonly string[]).includes("PAUSED")).toBe(true);
  });
});

describe("campaign edit + delete guards (CRUD round)", () => {
  test("campaign self-edit is allowed pre-LIVE — PAUSED included (pause-then-edit)", () => {
    expect((CAMPAIGN_EDITABLE_STATUSES as readonly string[]).includes("PAUSED")).toBe(true);
    expect((CAMPAIGN_EDITABLE_STATUSES as readonly string[]).includes("LIVE")).toBe(false);
    expect((CAMPAIGN_EDITABLE_STATUSES as readonly string[]).includes("ENDED")).toBe(false);
  });
  test("a material edit on an APPROVED or PAUSED campaign re-enters review (four-eyes coherence)", () => {
    expect(campaignEditReset("APPROVED", true)).toBe("PENDING_APPROVAL");
    expect(campaignEditReset("PAUSED", true)).toBe("PENDING_APPROVAL");
    // PENDING/REJECTED have no approval to invalidate; no reset.
    expect(campaignEditReset("PENDING_APPROVAL", true)).toBe(null);
    expect(campaignEditReset("REJECTED", true)).toBe("PENDING_APPROVAL");
    // A no-op save never invalidates a review.
    expect(campaignEditReset("APPROVED", false)).toBe(null);
  });
  test("advertiser delete is blocked while campaigns remain", () => {
    expect(advertiserDeleteBlockers(0)).toEqual([]);
    expect(advertiserDeleteBlockers(2).length).toBe(1);
    expect(advertiserDeleteBlockers(2)[0]).toContain("2 campaign(s)");
  });
  test("campaign delete is blocked while LIVE or while placements remain", () => {
    expect(campaignDeleteBlockers("APPROVED", 0)).toEqual([]);
    expect(campaignDeleteBlockers("LIVE", 0).length).toBe(1);
    expect(campaignDeleteBlockers("APPROVED", 3).length).toBe(1);
    expect(campaignDeleteBlockers("LIVE", 3).length).toBe(2); // both blockers
  });
  test("placement delete is blocked by serving history (FR-ADV-004 billing trail) or a LIVE campaign", () => {
    expect(placementDeleteBlockers("PENDING_APPROVAL", "APPROVED", 0, 0)).toEqual([]);
    expect(placementDeleteBlockers("ACTIVE", "LIVE", 0, 0).length).toBe(1);
    expect(placementDeleteBlockers("ACTIVE", "PAUSED", 12, 1).length).toBe(1);
    expect(placementDeleteBlockers("ACTIVE", "LIVE", 12, 1).length).toBe(2); // both blockers
    expect(placementDeleteBlockers("ACTIVE", "PAUSED", 12, 1)[0]).toContain("serving history");
  });
});
