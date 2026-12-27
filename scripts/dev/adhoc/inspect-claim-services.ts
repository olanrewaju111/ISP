// Adhoc: inspect hotspot services with 5A/5B suffix + claim audits (§25 debug).
import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const svcs = await db.service.findMany({
  where: { OR: [{ networkIdentity: { contains: "5A" } }, { networkIdentity: { contains: "5B" } }] },
  include: { account: { include: { customer: true } } },
  orderBy: { installedAt: "desc" },
  take: 10,
});
for (const s of svcs) console.log(s.networkIdentity, "|", s.account.accountNumber, "|", s.account.customer.type, "|", s.installedAt.toISOString(), "|", s.notes.slice(0, 70));
const audits = await db.auditLog.findMany({ where: { action: "HOTSPOT_DEVICE_CLAIM" }, orderBy: { createdAt: "desc" }, take: 8, select: { createdAt: true, afterJson: true } });
console.log("--- claims ---");
for (const a of audits) console.log(a.createdAt.toISOString(), a.afterJson);
await db.$disconnect();
