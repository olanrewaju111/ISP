// Attach a portal identity to a seeded demo account (dev tooling for app testing)
import { PrismaClient } from "../../src/lib/prisma-client";
import { createHash } from "node:crypto";
const db = new PrismaClient();
const hash = (pw: string) => createHash("sha256").update(`hfx-portal:${pw}`).digest("hex");
const acct = await db.customerAccount.findFirst({ where: { accountNumber: "HFX-A-0001" }, include: { customer: true, wallet: true } });
if (!acct) { console.log("seed account missing"); process.exit(1); }
await db.customerPortalUser.upsert({
  where: { email: "demo.customer@heedfx.test" },
  create: { email: "demo.customer@heedfx.test", phone: acct.customer.phone ?? "08030000001", passwordHash: hash("demo-pass-2026"), customerAccountId: acct.id, contactVerified: true, status: "ACTIVE" },
  update: { phone: acct.customer.phone ?? "08030000001", passwordHash: hash("demo-pass-2026"), customerAccountId: acct.id, contactVerified: true, status: "ACTIVE" },
});
console.log("portal user ready | wallet balance:", (acct.wallet?.balance ?? 0) / 100);
await db.$disconnect();
