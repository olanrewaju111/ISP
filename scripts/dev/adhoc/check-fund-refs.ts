import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const acct = await db.customerAccount.findUnique({ where: { accountNumber: "HFX-A-0001" } });
const pay = await db.payment.findUnique({ where: { reference: "PAY-000001" } });
console.log("payment:", pay?.reference, pay?.status, "walletId:", pay?.walletId);
const led = await db.walletLedger.findMany({
  where: { walletId: pay?.walletId ?? acct!.id, type: { in: ["FUNDING", "REFUND", "REVERSAL"] } },
  orderBy: { createdAt: "asc" }, take: 10,
  select: { reference: true, direction: true, type: true, amount: true },
});
console.log("funding-family ledger rows:", JSON.stringify(led, null, 1));
await db.$disconnect();
