import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const wallets = await db.wallet.findMany({ where: { agentId: { not: null } }, include: { agent: { select: { code: true } } } });
for (const w of wallets) {
  console.log(`\n== wallet for ${w.agent?.code} balance=${w.balance} totalFunded=${w.totalFunded} totalSpent=${w.totalSpent}`);
  const rows = await db.walletLedger.groupBy({ by: ["type", "direction", "status"], _count: true, _sum: { amount: true }, where: { walletId: w.id } });
  for (const r of rows) console.log(`   ${r.type}/${r.direction}/${r.status}: n=${r._count} sum=${r._sum.amount}`);
}
// purchase txns vs purchase call rows: how many AGENT_STOCK debits vs how many purchase "calls"?
const txnsByAgent = await db.voucherTransaction.groupBy({ by: ["agentId"], _count: true, where: { type: "PURCHASED_BY_AGENT" } });
console.log("\nPURCHASED_BY_AGENT txns by agent:", txnsByAgent.map(t => `${t.agentId.slice(-6)}=${t._count}`).join(" "));
// margin distribution for AG-001 sold
const a1 = await db.agent.findFirst({ where: { code: "AG-001" } });
const sold = await db.voucher.findMany({ where: { ownerAgentId: a1!.id, soldAt: { not: null } }, select: { retailPrice: true, wholesaleCost: true, status: true } });
const marginSum = sold.reduce((s, v) => s + (v.retailPrice - v.wholesaleCost), 0);
const retailSum = sold.reduce((s, v) => s + v.retailPrice, 0);
console.log(`\nAG-001 lifetime sold units=${sold.length} retailKobo=${retailSum} marginKobo=${marginSum}`);
const zeroMargin = sold.filter(v => v.retailPrice === v.wholesaleCost).length;
console.log(`zero-margin units=${zeroMargin}`);
await db.$disconnect();
