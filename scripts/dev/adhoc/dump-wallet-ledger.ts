import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const wid = "cmwjwn9xm018nsk6j2v1xd7t3";
const w = await db.wallet.findUnique({ where: { id: wid } });
console.log("balance:", w?.balance, "totalFunded:", w?.totalFunded, "totalSpent:", w?.totalSpent);
const rows = await db.walletLedger.findMany({ where: { walletId: wid }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
let run = 0;
for (const l of rows) {
  const delta = l.direction === "CREDIT" ? l.amount : -l.amount;
  if (l.status === "COMMITTED") run += delta;
  console.log(`${l.createdAt.toISOString().slice(0,16)} ${l.reference.padEnd(22)} ${l.direction}/${l.type}/${l.status} ${(delta/100).toFixed(2).padStart(10)}  running=${(run/100).toFixed(2)} balanceAfter=${(l.balanceAfter/100).toFixed(2)}`);
}
console.log("replay:", run, "balance:", w?.balance);
await db.$disconnect();
