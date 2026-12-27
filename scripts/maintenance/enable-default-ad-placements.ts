import { PrismaClient } from "../../src/lib/prisma-client";

const db = new PrismaClient();

async function main() {
  const now = new Date();
  const endsAt = new Date(now.getTime() + 28 * 864e5);

  const advertiser = await db.advertiser.upsert({
    where: { id: "live-demo-advertiser" },
    update: { name: "TechWave Media", contactEmail: "ads@techwave.ng", status: "ACTIVE" },
    create: { id: "live-demo-advertiser", name: "TechWave Media", contactEmail: "ads@techwave.ng", status: "ACTIVE", notes: "Default in-product advertising advertiser" },
  });

  const campaign = await db.advertisingCampaign.upsert({
    where: { id: "live-demo-campaign" },
    update: { advertiserId: advertiser.id, name: "December Gadget Fair", status: "LIVE", startsAt: new Date(now.getTime() - 864e5), endsAt, budgetKobo: 1500000, targetingJson: null },
    create: { id: "live-demo-campaign", advertiserId: advertiser.id, name: "December Gadget Fair", status: "LIVE", startsAt: new Date(now.getTime() - 864e5), endsAt, budgetKobo: 1500000, targetingJson: null, createdBy: "system", notes: "Default captive/customer advertising" },
  });

  await db.advertisementPlacement.upsert({
    where: { id: "live-demo-captive-placement" },
    update: { campaignId: campaign.id, surface: "CAPTIVE_PORTAL", name: "Portal Leaderboard 970x250", status: "ACTIVE", creativeTitle: "December Gadget Fair", creativeBody: "Up to 40% off routers and mesh nodes at TechWave stores — this December only.", weight: 50, approvedBy: "system", approvedAt: now },
    create: { id: "live-demo-captive-placement", campaignId: campaign.id, surface: "CAPTIVE_PORTAL", name: "Portal Leaderboard 970x250", status: "ACTIVE", creativeTitle: "December Gadget Fair", creativeBody: "Up to 40% off routers and mesh nodes at TechWave stores — this December only.", weight: 50, createdBy: "system", approvedBy: "system", approvedAt: now },
  });

  await db.advertisementPlacement.upsert({
    where: { id: "live-demo-app-placement" },
    update: { campaignId: campaign.id, surface: "CUSTOMER_APP", name: "App Home Tile", status: "ACTIVE", creativeTitle: "TechWave Gadget Fair", creativeBody: "Sponsored: upgrade your home network this December — up to 40% off routers and mesh nodes.", weight: 50, approvedBy: "system", approvedAt: now },
    create: { id: "live-demo-app-placement", campaignId: campaign.id, surface: "CUSTOMER_APP", name: "App Home Tile", status: "ACTIVE", creativeTitle: "TechWave Gadget Fair", creativeBody: "Sponsored: upgrade your home network this December — up to 40% off routers and mesh nodes.", weight: 50, createdBy: "system", approvedBy: "system", approvedAt: now },
  });

  console.log("Default captive and customer ad placements are LIVE.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
