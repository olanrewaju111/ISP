import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const ref = "AGS-MWMMGMMG-8C481E32";
const txns = await db.voucherTransaction.findMany({ where: { note: { contains: ref } }, include: { voucher: { select: { code: true, wholesaleCost: true, ownerAgentId: true } } } });
console.log(`txns referencing ${ref}:`, txns.length);
for (const t of txns) console.log(`  type=${t.type} agent=${t.agentId ?? "-"} note=${t.note} voucherOwner=${t.voucher.ownerAgentId ?? "-"} cost=${t.voucher.wholesaleCost}`);
const ledger = await db.walletLedger.findFirst({ where: { reference: ref } });
console.log("ledger row:", ledger?.reference, ledger?.amount, ledger?.status, "note:", ledger?.note, "createdAt:", ledger?.createdAt);
// how many txns of AG-001 are production-era (with ref)?
const ag1 = await db.agent.findFirst({ where: { code: "AG-001" } });
const all = await db.voucherTransaction.findMany({ where: { agentId: ag1!.id, type: "PURCHASED_BY_AGENT" }, include: { voucher: { select: { wholesaleCost: true } } } });
const withRef = all.filter((t) => /ledger\s+/.test(t.note ?? ""));
console.log(`AG-001 PURCHASED_BY_AGENT total=${all.length} withRef=${withRef.length} withoutRef=${all.length - withRef.length}`);
const withRefMoney = withRef.reduce((s, t) => s + t.voucher.wholesaleCost, 0);
console.log(`AG-001 money via withRef txns=${withRefMoney} (should equal Σ non-repair AGS rows claimed)`);
const repair = await db.walletLedger.findMany({ where: { reference: { startsWith: "AGS-REPAIR-AG-001" } } });
console.log("repair rows:", repair.map((r) => `${r.reference} ${r.amount} ${r.note?.slice(0, 80)}`));
await db.$disconnect();
