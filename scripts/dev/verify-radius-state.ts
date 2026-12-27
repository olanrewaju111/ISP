import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const sessions = await db.radiusSession.findMany({
  orderBy: { startedAt: "desc" }, take: 3,
  include: { nasDevice: false },
});
for (const s of sessions) {
  console.log(`session ${s.sessionKey} user=${s.username} status=${s.status} in=${s.inputOctetsMb.toFixed(1)}MB out=${s.outputOctetsMb.toFixed(1)}MB t=${s.sessionTimeSec}s`);
}
const events = await db.radiusAccounting.findMany({ orderBy: { createdAt: "desc" }, take: 6 });
for (const e of events) console.log(`  evt ${e.eventType} in=${e.inputOctetsMb.toFixed(1)}MB t=${e.sessionTimeSec}s anomaly=${e.anomaly ?? "-"} dup=${e.reportedAt.toISOString()}`);
const sub = await db.subscription.findFirst({ where: { serviceId: sessions[0]?.serviceId }, select: { dataUsedMb: true, downloadUsedMb: true, fupState: true } });
console.log("subscription usage:", JSON.stringify(sub));
await db.$disconnect();
