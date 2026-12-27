import { PrismaClient } from "../../../src/lib/prisma-client";
const db = new PrismaClient();
const payouts = await db.agentPayout.findMany({ orderBy: { createdAt: "asc" }, include: { agent: { select: { code: true, commissionRate: true } } } });
for (const p of payouts) {
  console.log(`${p.agent.code} ${p.reference} kind=${p.kind} status=${p.status} amount=${p.amount / 100} period=${p.periodKey ?? "-"} note=${p.note ?? "-"}`);
}
const agents = await db.agent.findMany({ select: { code: true, commissionRate: true } });
console.log(agents.map((a) => `${a.code} rate=${a.commissionRate}`).join("\n"));
await db.$disconnect();
