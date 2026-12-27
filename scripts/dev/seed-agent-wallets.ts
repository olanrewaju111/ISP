// Stage 3 A1 go-live seed: ensure every agent has a prepaid wallet, and seed
// the two ACTIVE demo agents with funding so the portal is usable immediately.
// Idempotent: wallet creation is by unique agentId; funding uses fixed
// references so re-running cannot double-credit (FR-WAL-005 dedupe guard).
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const SEED_FUNDS: Record<string, number> = {
  // AG-001 FreedomNet Hub — healthy float for lab trade and verification suites
  "AG-001": 2_000_000_00, // ₦2,000,000.00 in kobo
  // AG-002 SwiftLink Digital — smaller float
  "AG-002": 500_000_00, // ₦500,000.00 in kobo
};

const agents = await db.agent.findMany({ select: { id: true, code: true, status: true } });
for (const a of agents) {
  let w = await db.wallet.findUnique({ where: { agentId: a.id } });
  if (!w) {
    w = await db.wallet.create({ data: { agentId: a.id } });
    console.log(`wallet created for ${a.code} (${w.id})`);
  }
  const amt = SEED_FUNDS[a.code];
  if (!amt) continue;
  const reference = `AGF-SEED-${a.code}-0001`;
  const dup = await db.walletLedger.findUnique({ where: { reference } });
  if (dup) { console.log(`${a.code}: seed funding already present (${reference})`); continue; }
  const res = await db.wallet.update({ where: { id: w.id }, data: { balance: { increment: amt }, totalFunded: { increment: amt } } });
  await db.walletLedger.create({
    data: { walletId: w.id, direction: "CREDIT", amount: amt, balanceAfter: res.balance, type: "AGENT_FUNDING", reference, note: `Stage 3 go-live seed funding — ${a.code}` },
  });
  console.log(`${a.code}: funded ₦${(amt / 100).toLocaleString()} -> balance ₦${(res.balance / 100).toLocaleString()}`);
}
await db.$disconnect();
console.log("agent wallet seed complete");
