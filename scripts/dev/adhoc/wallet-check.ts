import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const wallets = await db.wallet.findMany({ select: { id: true, balance: true } });
console.log("wallets:", JSON.stringify(wallets));
const refs = await db.walletLedger.findMany({ where: { reference: { contains: "TEST-" } }, orderBy: { createdAt: "desc" }, take: 20, select: { reference: true, amount: true, type: true, createdAt: true, walletId: true } });
for (const r of refs) console.log(r.reference, r.amount, r.type, r.createdAt.toISOString(), r.walletId);
await db.$disconnect();
