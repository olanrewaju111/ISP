/**
 * PostgreSQL integration proof for advertising budget serialization.
 *
 * This must run against a real PostgreSQL database with more than one pooled
 * connection. SQLite's single-connection development mode cannot prove
 * cross-worker campaign-row locking.
 */
import { randomUUID } from "node:crypto";
import { db } from "../../src/lib/db";
import { recordClick, recordImpression } from "../../src/lib/ad-serving";

if (process.env.NODE_ENV === "production") {
  throw new Error("Advertising concurrency verification must never run in production");
}
if (!process.env.DATABASE_URL?.startsWith("postgres")) {
  throw new Error("This verification requires PostgreSQL to exercise real row-lock concurrency");
}

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const campaignIds: string[] = [];
let advertiserId: string | null = null;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  console.log(`PASS  ${message}`);
}

async function settledValues<T>(promises: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises);
  const rejected = settled.filter((x): x is PromiseRejectedResult => x.status === "rejected");
  if (rejected.length) {
    throw new Error(`Concurrent event transaction(s) failed: ${rejected.map((x) => String(x.reason)).join(" | ")}`);
  }
  return settled.map((x) => (x as PromiseFulfilledResult<T>).value);
}

try {
  const advertiser = await db.advertiser.create({
    data: { name: `Atomic budget verification ${suffix}`, status: "ACTIVE" },
  });
  advertiserId = advertiser.id;

  // CPM: 1,000 kobo per thousand impressions = 1 kobo per impression.
  // A 5-kobo budget admits exactly five events, regardless of concurrency.
  const cpmCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId,
      name: `Concurrent CPM ${suffix}`,
      status: "LIVE",
      pricingModel: "CPM",
      cpmKobo: 1000,
      budgetKobo: 5,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  campaignIds.push(cpmCampaign.id);
  const cpmPlacement = await db.advertisementPlacement.create({
    data: {
      campaignId: cpmCampaign.id,
      surface: "CAPTIVE_PORTAL",
      name: `Concurrent CPM placement ${suffix}`,
      status: "ACTIVE",
    },
  });

  const impressionResults = await settledValues(
    Array.from({ length: 50 }, (_, i) =>
      recordImpression(cpmPlacement.id, cpmCampaign.id, "CAPTIVE_PORTAL", `198.51.100.${(i % 200) + 1}`, new Date()),
    ),
  );
  const cpmAfter = await db.advertisementPlacement.findUniqueOrThrow({ where: { id: cpmPlacement.id } });
  const impressionRows = await db.adImpression.count({ where: { campaignId: cpmCampaign.id } });
  const acceptedImpressions = impressionResults.filter(Boolean).length;
  assert(
    acceptedImpressions === 5 && cpmAfter.impressions === 5 && impressionRows === 5,
    `CPM race: 50 concurrent attempts accepted exactly 5; counter=5; event rows=5; budget=5 kobo`,
  );

  // CPC: 300 kobo per click, 600-kobo budget. Forged caller values must not
  // influence accrual; only two clicks may be accepted and each is 300 kobo.
  const cpcCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId,
      name: `Concurrent CPC ${suffix}`,
      status: "LIVE",
      pricingModel: "CPC",
      cpcKobo: 300,
      budgetKobo: 600,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  campaignIds.push(cpcCampaign.id);
  const cpcPlacement = await db.advertisementPlacement.create({
    data: {
      campaignId: cpcCampaign.id,
      surface: "CUSTOMER_APP",
      name: `Concurrent CPC placement ${suffix}`,
      status: "ACTIVE",
      targetUrl: "https://example.com/landing",
    },
  });
  const clickResults = await settledValues(
    Array.from({ length: 50 }, (_, i) =>
      recordClick(cpcPlacement.id, cpcCampaign.id, `203.0.113.${(i % 200) + 1}`, new Date(), 999_999, true),
    ),
  );
  const cpcAfter = await db.advertisementPlacement.findUniqueOrThrow({ where: { id: cpcPlacement.id } });
  const clickRows = await db.adClickEvent.findMany({ where: { campaignId: cpcCampaign.id } });
  const acceptedClicks = clickResults.filter(Boolean).length;
  const revenueKobo = clickRows.reduce((sum, row) => sum + row.revenueKobo, 0);
  assert(
    acceptedClicks === 2 && cpcAfter.clicks === 2 && clickRows.length === 2
      && clickRows.every((row) => row.revenueKobo === 300) && revenueKobo === 600,
    `CPC race: 50 concurrent attempts accepted exactly 2; caller-forged rate ignored; event revenue=600 kobo`,
  );

  // Fresh lifecycle checks must be enforced inside the writer transaction,
  // not merely by getServable() before the write.
  const gateCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId,
      name: `Lifecycle gates ${suffix}`,
      status: "LIVE",
      pricingModel: "CPM",
      cpmKobo: 1000,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  campaignIds.push(gateCampaign.id);
  const gatePlacement = await db.advertisementPlacement.create({
    data: {
      campaignId: gateCampaign.id,
      surface: "CAPTIVE_PORTAL",
      name: `Lifecycle placement ${suffix}`,
      status: "ACTIVE",
    },
  });
  assert(
    !(await recordImpression(gatePlacement.id, gateCampaign.id, "CUSTOMER_APP", "192.0.2.10", new Date())),
    "writer rejects a caller-supplied surface that differs from the stored placement",
  );
  assert(
    !(await recordClick(gatePlacement.id, gateCampaign.id, "192.0.2.10", new Date())),
    "writer rejects direct click accounting when the placement has no destination URL",
  );
  await db.advertisementPlacement.update({ where: { id: gatePlacement.id }, data: { status: "PAUSED" } });
  assert(
    !(await recordImpression(gatePlacement.id, gateCampaign.id, "CAPTIVE_PORTAL", "192.0.2.10", new Date())),
    "writer rechecks placement ACTIVE status inside the transaction",
  );
  await db.advertisementPlacement.update({ where: { id: gatePlacement.id }, data: { status: "ACTIVE" } });
  await db.advertisingCampaign.update({ where: { id: gateCampaign.id }, data: { status: "PAUSED" } });
  assert(
    !(await recordImpression(gatePlacement.id, gateCampaign.id, "CAPTIVE_PORTAL", "192.0.2.10", new Date())),
    "writer rechecks campaign LIVE status inside the transaction",
  );
  await db.advertisingCampaign.update({ where: { id: gateCampaign.id }, data: { status: "LIVE" } });
  await db.advertiser.update({ where: { id: advertiser.id }, data: { status: "PAUSED" } });
  assert(
    !(await recordImpression(gatePlacement.id, gateCampaign.id, "CAPTIVE_PORTAL", "192.0.2.10", new Date())),
    "writer rechecks advertiser ACTIVE status inside the transaction",
  );

  await db.advertiser.update({ where: { id: advertiser.id }, data: { status: "ACTIVE" } });

  const consentCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId: advertiser.id,
      name: `Customer consent gate ${suffix}`,
      status: "LIVE",
      pricingModel: "CPC",
      cpcKobo: 100,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  campaignIds.push(consentCampaign.id);
  const smsCampaign = await db.advertisingCampaign.create({
    data: {
      advertiserId: advertiser.id,
      name: "SMS consent gate verification",
      status: "LIVE",
      pricingModel: "CPM",
      cpmKobo: 1000,
      startsAt: new Date(Date.now() - 60_000),
    },
  });
  campaignIds.push(smsCampaign.id);
  const smsPlacement = await db.advertisementPlacement.create({
    data: {
      campaignId: smsCampaign.id,
      surface: "SMS_FOOTER",
      name: "SMS consent placement",
      status: "ACTIVE",
    },
  });
  assert(
    !(await recordImpression(smsPlacement.id, smsCampaign.id, "SMS_FOOTER", "sms:masked-recipient", new Date())),
    "writer rejects sponsored SMS impressions without explicit advertising consent",
  );
  assert(
    await recordImpression(smsPlacement.id, smsCampaign.id, "SMS_FOOTER", "sms:masked-recipient", new Date(), true),
    "writer accepts sponsored SMS impressions only after consent verification",
  );

  const consentPlacement = await db.advertisementPlacement.create({
    data: {
      campaignId: consentCampaign.id,
      surface: "CUSTOMER_APP",
      name: `Consent placement ${suffix}`,
      status: "ACTIVE",
      targetUrl: "https://example.com/consent",
    },
  });
  assert(
    !(await recordImpression(consentPlacement.id, consentCampaign.id, "CUSTOMER_APP", "192.0.2.20", new Date())),
    "writer rejects customer-app impressions without explicit consent",
  );
  assert(
    !(await recordClick(consentPlacement.id, consentCampaign.id, "192.0.2.20", new Date(), undefined, false)),
    "writer rejects customer-app clicks without explicit consent",
  );
  assert(
    await recordImpression(consentPlacement.id, consentCampaign.id, "CUSTOMER_APP", "192.0.2.20", new Date(), true),
    "writer accepts customer-app impressions only with verified consent",
  );
  assert(
    await recordClick(consentPlacement.id, consentCampaign.id, "192.0.2.20", new Date(), undefined, true),
    "writer accepts customer-app clicks only with verified consent",
  );

  console.log("Advertising atomicity verification completed.");
} catch (error) {
  console.error("FAIL  Advertising atomicity verification", error);
  process.exitCode = 1;
} finally {
  try {
    if (campaignIds.length) {
      await db.adImpression.deleteMany({ where: { campaignId: { in: campaignIds } } });
      await db.adClickEvent.deleteMany({ where: { campaignId: { in: campaignIds } } });
      await db.advertisementPlacement.deleteMany({ where: { campaignId: { in: campaignIds } } });
      await db.advertisingCampaign.deleteMany({ where: { id: { in: campaignIds } } });
    }
    if (advertiserId) await db.advertiser.delete({ where: { id: advertiserId } });
  } catch (cleanupError) {
    console.error("FAIL  Advertising verification fixture cleanup", cleanupError);
    process.exitCode = 1;
  }
  await db.$disconnect();
}
