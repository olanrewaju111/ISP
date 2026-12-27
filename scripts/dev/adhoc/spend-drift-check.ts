import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const monthKey = new Date().toISOString().slice(0, 7);
const agents = await db.agent.findMany({ include: { voucherTxns: { where: { type: "PURCHASED_BY_AGENT" }, include: { voucher: { select: { wholesaleCost: true, createdAt: true } } } } } });
for (const a of agents) {
  const life = a.voucherTxns.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
  const month = a.voucherTxns.filter((t) => t.createdAt.toISOString().slice(0, 7) === monthKey).reduce((s, t) => s + t.voucher.wholesaleCost, 0);
  const eff = a.spendMonth === monthKey ? a.monthlySpendKobo : 0;
  const fires = life !== eff && a.spendMonth === monthKey && a.voucherTxns.length > 0;
  console.log(`${a.code}: lifetime=${life} month=${month} accumulator=${eff} spendMonth=${a.spendMonth ?? "-"} exception_fires=${fires}`);
}
await db.$disconnect();
