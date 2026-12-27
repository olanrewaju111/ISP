// Provision lab RADIUS credentials on a seeded demo service (dev tooling only)
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const svc = await db.service.findUnique({
  where: { networkIdentity: "abayoj.lek1" },
  include: { subscriptions: true, account: { include: { customer: true } } },
});
if (!svc) { console.log("no service"); process.exit(1); }
await db.service.update({ where: { id: svc.id }, data: { radiusSecret: "labpass123" } });
console.log("service:", svc.code, svc.status, "| subs:", svc.subscriptions.map(s => `${s.status} exp=${s.expiryTime?.toISOString?.()}`).join(", "));
console.log("customer:", svc.account.customer.status, "| account:", svc.account.status);
await db.$disconnect();
