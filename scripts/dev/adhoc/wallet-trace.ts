import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const rows = await db.walletLedger.findMany({
  where: { walletId: "cmwjwn9xm018nsk6j2v1xd7t3" },
  orderBy: { createdAt: "desc" },
  take: 40,
  select: { reference: true, amount: true, type: true, balanceAfter: true, createdAt: true, note: true },
});
for (const r of rows.reverse()) console.log(r.createdAt.toISOString(), String(r.amount).padStart(9), String(r.balanceAfter).padStart(10), r.type.padEnd(12), (r.reference ?? "").slice(0, 40).padEnd(40), (r.note ?? "").slice(0, 50));
await db.$disconnect();
