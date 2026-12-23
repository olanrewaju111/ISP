// PostgreSQL integration probe for concurrent advertising budget enforcement.
// Run only against a disposable CI database. It creates and removes isolated
// advertiser/campaign/placement fixtures and never touches seeded records.
import { db } from "@/lib/db";
import { recordClick, recordImpression } from "@/lib/ad-serving";

if (process.env.NODE_ENV === "production") {
  throw new Error("Advertising budget concurrency probe must never run in production");
}
if (!process.env.DATABASE_URL?.startsWith("postgres")) {
  throw new Error("This probe must run against PostgreSQL to exercise production row-lock semantics");
}

const suffix = Date.now().toString(36);
const advertiserId = `verify-ad-budget-${suffix}`;
let impressionCampaignId: string | null = null;
let impressionPlacementId: string | null = null;
let clickCampaignId: string | null = null;
let clickPlacementId: string | null = null;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  console.log(`PASS ${message}`);
}

try {
  const advertiser = await db.advertiser.create({
    data: { id: advertiserId, name: `CI ad budget ${suffix}`, status: "ACTIVE" },
  });

  const impressionCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId: advertiser.id,
      name: `CI CPM cap ${suffix}`,
      status: "LIVE",
      pricingModel: "CPM",
      cpmKobo: 1,
      budgetKobo: 5,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  impressionCampaignId = impressionCampaign.id;
  const impressionPlacement = await db.advertisementPlacement.create({
    data: { campaignId: impressionCampaign.id, name: "CI CPM placement", surface: "CAPTIVE_PORTAL", status: "ACTIVE" },
  });
  impressionPlacementId = impressionPlacement.id;

  const impressionResults = await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      recordImpression(impressionPlacement.id, impressionCampaign.id, "CAPTIVE_PORTAL", `198.51.100.${i + 1}`, new Date()),
    ),
  );
  const impressionRow = await db.advertisementPlacement.findUniqueOrThrow({ where: { id: impressionPlacement.id } });
  const impressionEvents = await db.adImpression.count({ where: { placementId: impressionPlacement.id } });
  assert(impressionResults.filter(Boolean).length === 5, "25 concurrent CPM impression attempts accept exactly 5 within a 5-kobo cap");
  assert(impressionRow.impressions === 5 && impressionEvents === 5, "CPM counter and immutable event rows both equal the 5 accepted impressions");

  const clickCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId: advertiser.id,
      name: `CI CPC cap ${suffix}`,
      status: "LIVE",
      pricingModel: "CPC",
      cpcKobo: 300,
      budgetKobo: 600,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  clickCampaignId = clickCampaign.id;
  const clickPlacement = await db.advertisementPlacement.create({
    data: { campaignId: clickCampaign.id, name: "CI CPC placement", surface: "CUSTOMER_APP", status: "ACTIVE" },
  });
  clickPlacementId = clickPlacement.id;

  const clickResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      recordClick(clickPlacement.id, clickCampaign.id, `203.0.113.${i + 1}`, new Date(), 999_999),
    ),
  );
  const clickRow = await db.advertisementPlacement.findUniqueOrThrow({ where: { id: clickPlacement.id } });
  const clickEvents = await db.adClickEvent.findMany({ where: { placementId: clickPlacement.id } });
  const clickRevenue = clickEvents.reduce((sum, event) => sum + event.revenueKobo, 0);
  assert(clickResults.filter(Boolean).length === 2, "20 concurrent CPC click attempts accept exactly 2 within a 600-kobo cap");
  assert(clickRow.clicks === 2 && clickEvents.length === 2 && clickRevenue === 600,
    "CPC counters and events reconcile to 600 kobo using the campaign rate, not the forged caller rate");
} finally {
  if (impressionPlacementId) {
    await db.adImpression.deleteMany({ where: { placementId: impressionPlacementId } });
    await db.advertisementPlacement.deleteMany({ where: { id: impressionPlacementId } });
  }
  if (clickPlacementId) {
    await db.adClickEvent.deleteMany({ where: { placementId: clickPlacementId } });
    await db.advertisementPlacement.deleteMany({ where: { id: clickPlacementId } });
  }
  if (impressionCampaignId) await db.advertisingCampaign.deleteMany({ where: { id: impressionCampaignId } });
  if (clickCampaignId) await db.advertisingCampaign.deleteMany({ where: { id: clickCampaignId } });
  await db.advertiser.deleteMany({ where: { id: advertiserId } });
  await db.$disconnect();
}
