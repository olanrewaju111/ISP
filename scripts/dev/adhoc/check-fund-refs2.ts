import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const acct = await db.customerAccount.findUnique({ where: { accountNumber: "HFX-A-0001" } });
const wallet = await db.wallet.findUnique({ where: { customerAccountId: acct!.id } });
console.log("wallet:", wallet?.id, "balance:", wallet?.balance);
const led = await db.walletLedger.findMany({
  where: { walletId: wallet!.id, type: { in: ["FUNDING", "REFUND", "REVERSAL"] } },
  orderBy: { createdAt: "asc" }, take: 12,
  select: { reference: true, direction: true, type: true, amount: true },
});
for (const l of led) console.log(`  ${l.reference} ${l.direction}/${l.type} ${(l.amount/100).toFixed(2)}`);
const payments = await db.payment.findMany({ where: { customerAccountId: acct!.id, status: "SUCCESSFUL" }, take: 6, orderBy: { initiatedAt: "asc" }, select: { reference: true, walletId: true, amount: true } });
console.log("successful payments:");
for (const p of payments) console.log(`  ${p.reference} walletId=${p.walletId} ₦${(p.amount/100).toFixed(2)}`);
await db.$disconnect();
