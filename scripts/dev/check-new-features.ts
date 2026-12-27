// Verification: voucher expiry set at generation + SLA sweep escalation
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

const vouchers = await db.voucher.findMany({
  orderBy: { createdAt: "desc" },
  take: 2,
  select: { code: true, status: true, expiresAt: true, createdAt: true },
});
console.log("=== Voucher expiry (latest batch) ===");
for (const v of vouchers) {
  console.log(`${v.code} status=${v.status} createdAt=${v.createdAt.toISOString().slice(0, 10)} expiresAt=${v.expiresAt?.toISOString().slice(0, 10) ?? "NULL"}`);
}

// Force one ticket into SLA breach and re-run the sweep logic path via processor
const t = await db.supportTicket.findFirst({ where: { status: { in: ["OPEN", "IN_PROGRESS"] } } });
if (t) {
  await db.supportTicket.update({ where: { id: t.id }, data: { slaDueAt: new Date(Date.now() - 3600_000) } });
  console.log(`=== Ticket ${t.reference} forced into SLA breach ===`);
}
process.exit(0);
