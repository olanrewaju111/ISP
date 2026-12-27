import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const ag1 = await db.agent.findFirst({ where: { code: "AG-001" } });
const wallet = await db.wallet.findUnique({ where: { agentId: ag1!.id } });
const stock = await db.walletLedger.findMany({ where: { walletId: wallet!.id, type: "AGENT_STOCK", status: "COMMITTED" } });
const txns = await db.voucherTransaction.findMany({ where: { agentId: ag1!.id, type: "PURCHASED_BY_AGENT" }, include: { voucher: { select: { wholesaleCost: true } } } });
const allMoney = txns.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
const withRef = txns.filter((t) => /ledger\s+/.test(t.note ?? ""));
const withRefMoney = withRef.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
const nonRepair = stock.filter((l) => !l.reference.startsWith("AGS-REPAIR-"));
const repair = stock.filter((l) => l.reference.startsWith("AGS-REPAIR-"));
const nonRepairTotal = nonRepair.reduce((s, l) => s + l.amount, 0);
const repairTotal = repair.reduce((s, l) => s + l.amount, 0);
const stockTotal = nonRepairTotal + repairTotal;
// claim map
const refMoney = new Map<string, number>();
for (const t of withRef) { const r = /ledger\s+([A-Za-z0-9-]+)/.exec(t.note!)![1]; refMoney.set(r, (refMoney.get(r) ?? 0) + t.voucher.wholesaleCost); }
const claimed = nonRepair.filter((l) => refMoney.has(l.reference));
const orphans = nonRepair.filter((l) => !refMoney.has(l.reference));
const claimedTotal = claimed.reduce((s, l) => s + l.amount, 0);
const orphanTotal = orphans.reduce((s, l) => s + l.amount, 0);
console.log(`txns: total=${txns.length} money=${allMoney} | withRef=${withRef.length} money=${withRefMoney}`);
console.log(`AGENT_STOCK: total=${stock.length} money=${stockTotal} | nonRepair=${nonRepair.length} money=${nonRepairTotal} | repair=${repair.length} money=${repairTotal}`);
console.log(`nonRepair split: claimed=${claimed.length} money=${claimedTotal} | orphan=${orphans.length} money=${orphanTotal}`);
console.log(`repair note: ${repair[0]?.note}`);
console.log(`wallet balance=${wallet!.balance} (kobo) = ${wallet!.balance / 100} naira`);
console.log(`Σ txns money (${allMoney}) vs nonRepair+... : repair(${repairTotal}) + legacy-only(${allMoney - withRefMoney}) = ${repairTotal + allMoney - withRefMoney}`);
await db.$disconnect();
