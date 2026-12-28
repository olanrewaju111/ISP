// §43 fixture prep — make the advertising demo ACTUALLY SERVE on a database
// that was seeded before the fix. Two honest gaps meant /hotspot and /portal
// showed no ads even with the wiring correct:
//   1. the only LIVE campaign ("December Gadget Fair") was seeded with
//      startsAt = +10 days — outside its own effective window forever;
//   2. its placements carried no creativeTitle/creativeBody, so even in-window
//      there was nothing to render.
// This script is IDEMPOTENT: it finds the campaign by name (creating the
// advertiser/campaign/placements only if genuinely missing) and updates the
// window + creative text to the same values the §43 seed now writes. It also
// ensures a portal verify user (ads-verify@heedfx.ng / demo123) on an existing
// seeded customer account with adConsent=true, so /api/ads/serve can be probed
// end-to-end. Direct DB writes are fixtures for DEMO DATA only — no audit,
// RBAC or money path is touched.
// NB: "@/lib/…" alias imports, not "../../src/lib/…" relative — bun's
// relative resolver currently returns "Cannot find module" for NEW files in
// scripts/dev/adhoc (older siblings keep working off a warm cache); the
// tsconfig alias path resolves reliably either way.
import { db } from "@/lib/db";
import { hashCustomerPassword } from "@/lib/customer-auth";

const IN_WINDOW = { startsAt: daysAgo(1), endsAt: daysAhead(28) };
const CAPTIVE_CREATIVE = {
  creativeTitle: "December Gadget Fair",
  creativeBody: "Up to 40% off routers and mesh nodes at TechWave stores — this December only.",
};
const APP_CREATIVE = {
  creativeTitle: "TechWave Gadget Fair",
  creativeBody: "Sponsored: upgrade your home network this December — up to 40% off routers and mesh nodes.",
};
const VERIFY_EMAIL = "ads-verify@heedfx.ng";
const VERIFY_PASSWORD = "demo123";

function daysAgo(d: number): Date { return new Date(Date.now() - d * 864e5); }
function daysAhead(d: number): Date { return new Date(Date.now() + d * 864e5); }

async function main() {
  // 1) campaign + placements (create-if-missing, then always align window + creatives)
  let adv = await db.advertiser.findFirst({ where: { name: "TechWave Media" } });
  if (!adv) adv = await db.advertiser.create({ data: { name: "TechWave Media", contactEmail: "ads@techwave.ng", status: "ACTIVE" } });

  let camp = await db.advertisingCampaign.findFirst({ where: { name: "December Gadget Fair" } });
  if (!camp) {
    camp = await db.advertisingCampaign.create({
      data: { advertiserId: adv.id, name: "December Gadget Fair", status: "LIVE", ...IN_WINDOW, budgetKobo: 1500000, notes: "Captive portal banner + app tile" },
    });
  } else if (camp.status !== "LIVE") {
    camp = await db.advertisingCampaign.update({ where: { id: camp.id }, data: { status: "LIVE" } });
  }
  await db.advertisingCampaign.update({ where: { id: camp.id }, data: IN_WINDOW });

  const captive = await db.advertisementPlacement.findFirst({ where: { campaignId: camp.id, surface: "CAPTIVE_PORTAL" } });
  if (!captive) {
    await db.advertisementPlacement.create({ data: { campaignId: camp.id, surface: "CAPTIVE_PORTAL", name: "Portal Leaderboard 970x250", ...CAPTIVE_CREATIVE } });
  } else {
    await db.advertisementPlacement.update({ where: { id: captive.id }, data: { status: "ACTIVE", ...CAPTIVE_CREATIVE } });
  }
  const appTile = await db.advertisementPlacement.findFirst({ where: { campaignId: camp.id, surface: "CUSTOMER_APP" } });
  if (!appTile) {
    await db.advertisementPlacement.create({ data: { campaignId: camp.id, surface: "CUSTOMER_APP", name: "App Home Tile", ...APP_CREATIVE } });
  } else {
    await db.advertisementPlacement.update({ where: { id: appTile.id }, data: { status: "ACTIVE", ...APP_CREATIVE } });
  }

  // 2) portal verify user (adConsent=true) bound to an ACTIVE seeded account
  // that has NO portal user yet (customerAccountId is UNIQUE on
  // CustomerPortalUser — piggybacking on a self-registered account would
  // collide, and we must never touch an existing user's credentials).
  const acct = await db.customerAccount.findFirst({
    where: { status: "ACTIVE", customer: { status: "ACTIVE" }, portalUser: { is: null } },
    orderBy: { createdAt: "asc" },
    include: { customer: { select: { name: true } } },
  });
  if (!acct) throw new Error("no ACTIVE customer account without a portal user — seed the database first");
  const existing = await db.customerPortalUser.findUnique({ where: { email: VERIFY_EMAIL } });
  if (existing) {
    // email exists but on another account — move it here (unique on both sides)
    await db.customerPortalUser.update({
      where: { email: VERIFY_EMAIL },
      data: { customerAccountId: acct.id, passwordHash: await hashCustomerPassword(VERIFY_PASSWORD), contactVerified: true, status: "ACTIVE" },
    });
  } else {
    await db.customerPortalUser.create({
      data: { email: VERIFY_EMAIL, passwordHash: await hashCustomerPassword(VERIFY_PASSWORD), customerAccountId: acct.id, contactVerified: true },
    });
  }
  await db.customerAccount.update({ where: { id: acct.id }, data: { adConsent: true } });

  const check = await db.advertisementPlacement.count({ where: { campaignId: camp.id, surface: { in: ["CAPTIVE_PORTAL", "CUSTOMER_APP"] } } });
  console.log(`[fixture] campaign "${camp.name}" in-window until ${IN_WINDOW.endsAt.toISOString()}; placements: ${check}; verify user ${VERIFY_EMAIL} on account ${acct.accountNumber} (${acct.customer.name}) with adConsent=true`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error("[fixture] FAILED:", e); process.exit(1); });
