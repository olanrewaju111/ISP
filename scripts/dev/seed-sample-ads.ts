// One-off: seed the three SAMPLE captive-portal advertisements with
// platform-hosted (uploaded) banner images — idempotent, safe to re-run.
//
// The images live in public/uploads/ads/ (committed to the repo and servable
// same-origin) and the placements reference them by their /uploads/ads/...
// path — the "uploaded, not external URL" creative rule. All four-eyes /
// BR-042 serving gates are satisfied by construction (advertiser ACTIVE,
// campaign LIVE with a live window and ample budget headroom, placements
// ACTIVE with creative text + image), so the slider on /hotspot serves them
// immediately.
// Usage: bun scripts/dev/seed-sample-ads.ts
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const ADVERTISER = "Spectrum Media NG";
const CAMPAIGN = "Hotspot Promos — Late 2026";

const ADS = [
  {
    name: "Weekend Doubler — Day Pass promo",
    image: "/uploads/ads/ad-weekend-doubler.png",
    title: "Weekend Special: Double data on every Day Pass",
    body: "Buy any day pass on Saturday or Sunday and your allowance is doubled automatically.",
    weight: 10,
  },
  {
    name: "Home Fiber launch banner",
    image: "/uploads/ads/ad-home-fiber.png",
    title: "myWorldConnect Home Fiber is here — 20 Mbps from NGN 8,500/month",
    body: "Unlimited household internet with fair-usage transparency. Sign up at the customer portal.",
    weight: 8,
  },
  {
    name: "Refer & Earn banner",
    image: "/uploads/ads/ad-refer-earn.png",
    title: "Refer a friend — you both get 1 GB free",
    body: "Invite a friend to any myWorldConnect hotspot and 1 GB lands in your account instantly.",
    weight: 6,
  },
];

async function main() {
  // Advertiser — ACTIVE so its placements are servable.
  let adv = await db.advertiser.findFirst({ where: { name: ADVERTISER } });
  if (!adv) {
    adv = await db.advertiser.create({
      data: { name: ADVERTISER, contactEmail: "ads@spectrummedia.ng", status: "ACTIVE", notes: "Demo advertiser for the sample captive-portal banners (seeded, uploaded creatives)." },
    });
    console.log(`advertiser created: ${ADVERTISER}`);
  } else if (adv.status !== "ACTIVE") {
    await db.advertiser.update({ where: { id: adv.id }, data: { status: "ACTIVE" } });
    console.log(`advertiser activated: ${ADVERTISER}`);
  } else {
    console.log(`advertiser ok: ${ADVERTISER}`);
  }

  // Campaign — LIVE, inside its serving window, budget headroom for the demo.
  const now = new Date();
  let camp = await db.advertisingCampaign.findFirst({ where: { advertiserId: adv.id, name: CAMPAIGN } });
  if (!camp) {
    camp = await db.advertisingCampaign.create({
      data: {
        advertiserId: adv.id,
        name: CAMPAIGN,
        status: "LIVE",
        startsAt: new Date(now.getTime() - 86_400_000),
        endsAt: new Date(now.getTime() + 90 * 86_400_000),
        budgetKobo: 5_000_000, // NGN 50,000 — far above demo spend
        pricingModel: "CPM",
        cpmKobo: 1500,
        createdBy: "system",
        approvedBy: "system",
        approvedAt: now,
        notes: "Seeded sample campaign backing the /hotspot ad slider.",
      },
    });
    console.log(`campaign created (LIVE): ${CAMPAIGN}`);
  } else {
    console.log(`campaign ok: ${CAMPAIGN}`);
  }

  // Placements — ACTIVE on the CAPTIVE_PORTAL surface with uploaded creatives.
  for (const ad of ADS) {
    const existing = await db.advertisementPlacement.findFirst({
      where: { campaignId: camp.id, surface: "CAPTIVE_PORTAL", name: ad.name },
    });
    if (existing) {
      await db.advertisementPlacement.update({
        where: { id: existing.id },
        data: {
          status: "ACTIVE",
          creativeTitle: ad.title,
          creativeBody: ad.body,
          creativeImageUrl: ad.image,
          weight: ad.weight,
        },
      });
      console.log(`placement updated: ${ad.name} (${ad.image})`);
    } else {
      await db.advertisementPlacement.create({
        data: {
          campaignId: camp.id,
          surface: "CAPTIVE_PORTAL",
          name: ad.name,
          status: "ACTIVE",
          creativeTitle: ad.title,
          creativeBody: ad.body,
          creativeImageUrl: ad.image,
          weight: ad.weight,
          createdBy: "system",
          approvedBy: "system",
          approvedAt: now,
          note: "Sample creative — banner image is platform-hosted under /uploads/ads/.",
        },
      });
      console.log(`placement created: ${ad.name} (${ad.image})`);
    }
  }

  console.log("Sample ads seeded — /api/ads/captive should now return the slider payload.");
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => db.$disconnect());
