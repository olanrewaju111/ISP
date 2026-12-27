// One-off: backfill data-rollover defaults into the live dev DB.
//  - upsert the three configurable grace settings (category BILLING)
//  - enable rollover on existing paid fixed-allowance plans that are not
//    excluded categories (free/promotional/unlimited/complimentary never qualify)
//  - add the PRD-FLEX-30 monthly rollover demo plan when missing
// Idempotent — safe to re-run. Usage: bun scripts/dev/enable-rollover-defaults.ts
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const GB = 1024;

const settings: [string, string, string, string][] = [
  ["rollover_grace_daily_hours", "24", "BILLING", "Rollover grace for daily plans (hours)"],
  ["rollover_grace_weekly_days", "7", "BILLING", "Rollover grace for weekly plans (days)"],
  ["rollover_grace_monthly_days", "7", "BILLING", "Rollover grace for monthly plans (days)"],
];

async function main() {
  for (const [key, value, category, label] of settings) {
    await db.systemSetting.upsert({
      where: { key },
      create: { key, value, category, label, updatedBy: "rollover-defaults" },
      update: {}, // keep any operator-tuned value
    });
    console.log(`setting ${key} = ${value} (${category})`);
  }

  // Eligible = paid plans with a fixed allowance whose category is a real data plan.
  const eligible = await db.product.findMany({
    where: {
      status: "ACTIVE",
      retailPrice: { gt: 0 },
      dataAllowanceMb: { not: null },
      category: { in: ["FIXED_DATA", "SPEED_RATED", "HYBRID", "TIME_BASED"] },
    },
  });
  for (const p of eligible) {
    if (!p.rolloverEnabled) {
      await db.product.update({ where: { id: p.id }, data: { rolloverEnabled: true } });
      console.log(`rollover enabled: ${p.code} (${p.name})`);
    } else {
      console.log(`rollover already on: ${p.code}`);
    }
  }

  const flex = await db.product.findUnique({ where: { code: "PRD-FLEX-30" } });
  if (!flex) {
    const p = await db.product.create({
      data: {
        code: "PRD-FLEX-30",
        name: "Flex Fiber 30GB Monthly",
        category: "FIXED_DATA",
        retailPrice: 550000,
        wholesalePrice: 420000,
        validityDays: 30,
        downloadKbps: 20480,
        uploadKbps: 10240,
        dataAllowanceMb: 30 * GB,
        billingCycle: "MONTHLY",
        rolloverEnabled: true,
        rolloverMaxMb: 10 * GB,
        terms: "30GB fixed allowance valid 30 days. Up to 10GB unused data rolls into the next cycle and stays usable for the monthly rollover grace period (Settings → BILLING).",
      },
    });
    await db.productVersion.create({
      data: { productId: p.id, version: 1, snapshot: JSON.stringify({ price: p.retailPrice, wholesale: p.wholesalePrice, dl: p.downloadKbps, ul: p.uploadKbps, allowance: p.dataAllowanceMb, validityDays: p.validityDays, rolloverEnabled: p.rolloverEnabled, rolloverMaxMb: p.rolloverMaxMb }) },
    });
    console.log(`created ${p.code} — Flex Fiber 30GB Monthly (rollover ≤ 10GB)`);
  } else {
    console.log("PRD-FLEX-30 already present");
  }
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => db.$disconnect());
