import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const wid = "cmwjwn9xm018nsk6j2v1xd7t3";
const rows = await db.walletLedger.findMany({ where: { walletId: wid }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const committed = rows.filter(r => r.status === "COMMITTED");
// 1. balanceAfter chain break?
let breaks = 0;
for (let i = 1; i < committed.length; i++) {
  const prev = committed[i-1]!, cur = committed[i]!;
  const expect = prev.balanceAfter + (cur.direction === "CREDIT" ? cur.amount : -cur.amount);
  if (expect !== cur.balanceAfter) {
    breaks++;
    if (breaks <= 6) console.log(`CHAIN BREAK at ${cur.reference}: expect ${(expect/100).toFixed(2)} got ${(cur.balanceAfter/100).toFixed(2)} (prev ${(prev.balanceAfter/100).toFixed(2)} ${cur.direction} ${(cur.amount/100).toFixed(2)})`);
  }
}
console.log("chain breaks:", breaks);
// 2. last committed row balanceAfter vs wallet balance
const head = committed[committed.length-1]!;
console.log(`head: ${head.reference} balanceAfter=${(head.balanceAfter/100).toFixed(2)} at ${head.createdAt.toISOString().slice(0,16)}`);
const w = await db.wallet.findUnique({ where: { id: wid } })!;
console.log("wallet balance:", (w.balance/100).toFixed(2), "totalFunded:", (w.totalFunded/100).toFixed(2), "totalSpent:", (w.totalSpent/100).toFixed(2));
const credits = committed.filter(r=>r.direction==="CREDIT").reduce((s,r)=>s+r.amount,0);
const debits = committed.filter(r=>r.direction==="DEBIT").reduce((s,r)=>s+r.amount,0);
console.log("Σ credits:", (credits/100).toFixed(2), "Σ debits:", (debits/100).toFixed(2), "replay:", ((credits-debits)/100).toFixed(2));
// funding credits vs totalFunded
const fundCredits = committed.filter(r=>r.type==="FUNDING").reduce((s,r)=>s+r.amount,0);
console.log("Σ FUNDING credits:", (fundCredits/100).toFixed(2), "vs totalFunded", (w.totalFunded/100).toFixed(2));
// non-committed rows
const other = rows.filter(r=>r.status!=="COMMITTED");
console.log("non-committed rows:", other.length, other.slice(0,5).map(r=>`${r.reference}/${r.status}`).join(", "));
// rows after head (later createdAt but maybe out-of-order?)
const tail = rows.slice(Math.max(0, rows.indexOf(head)+1));
console.log("rows after head:", tail.length, tail.slice(0,8).map(r=>`${r.reference}/${r.direction}/${r.type}/${r.status}`).join(", "));
await db.$disconnect();
