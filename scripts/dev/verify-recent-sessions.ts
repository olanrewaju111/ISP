// Query recent RADIUS sessions + events + audit rejects (verification helper)
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();
const sessions = await db.radiusSession.findMany({ orderBy: { startedAt: "desc" }, take: 3 });
for (const s of sessions) console.log(`session ${s.sessionKey} user=${s.username} status=${s.status} in=${s.inputOctetsMb.toFixed(2)}MB out=${s.outputOctetsMb.toFixed(2)}MB t=${s.sessionTimeSec}s`);
const latest = sessions[0];
if (latest) {
  const events = await db.radiusAccounting.findMany({ where: { sessionId: latest.id }, orderBy: { createdAt: "asc" } });
  for (const e of events) console.log(`  evt ${e.eventType} in=${e.inputOctetsMb.toFixed(2)}MB out=${e.outputOctetsMb.toFixed(2)}MB t=${e.sessionTimeSec}s anomaly=${e.anomaly ?? "-"}`);
  console.log(`duplicate rows: ${events.filter((e) => e.anomaly === "DUPLICATE_EVENT").length}`);
}
const rejects = await db.auditLog.count({ where: { action: "RADIUS_AUTH_REJECT" } });
console.log(`audit RADIUS_AUTH_REJECT rows: ${rejects}`);
const nas = await db.nASDevice.findUnique({ where: { code: "lab-nas" }, select: { status: true, lastSeenAt: true } });
console.log(`nas lab-nas: ${nas?.status} lastSeen=${nas?.lastSeenAt?.toISOString()}`);
await db.$disconnect();
