// Check event timestamps for dedup analysis
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const sessions = await db.radiusSession.findMany({ orderBy: { startedAt: "desc" }, take: 3 });
for (const s of sessions) {
  console.log(`session ${s.sessionKey.slice(0, 12)}... user=${s.username} started=${s.startedAt.toISOString()}`);
  const events = await db.radiusAccounting.findMany({ where: { sessionId: s.id }, orderBy: { reportedAt: "asc" } });
  for (const e of events) console.log(`   ${e.reportedAt.toISOString()} ${e.eventType} in=${e.inputOctetsMb} out=${e.outputOctetsMb} processed=${e.processed} anomaly=${e.anomaly ?? "-"}`);
}
await db.$disconnect();
