// Verify the e2e RADIUS session state after the lab NAS acceptance run
// (FreeRADIUS acct_unique hashes User-Name,Acct-Session-ID,NAS-IP-Address,NAS-Identifier)
import { createHash } from "node:crypto";
import { PrismaClient } from "../../src/lib/prisma-client";
const db = new PrismaClient();

// FreeRADIUS acct_unique hashes User-Name,Acct-Session-ID,NAS-IP-Address,NAS-Identifier;
// a NAS that omits NAS-IP-Address gets it auto-populated from the packet source (127.0.0.1 here)
const SESSION_KEY = createHash("md5").update("abayoj.lek1,hfx-lab-e2e-20261117,127.0.0.1,lab-nas").digest("hex");
const s = await db.radiusSession.findUnique({ where: { sessionKey: SESSION_KEY } });
if (!s) { console.log(`E2E SESSION MISSING (acct_unique key ${SESSION_KEY})`); process.exit(1); }
console.log(`session ${s.sessionKey}: user=${s.username} status=${s.status} framedIp=${s.framedIp ?? "-"}`);
console.log(`  counters: in=${s.inputOctetsMb.toFixed(2)}MB out=${s.outputOctetsMb.toFixed(2)}MB time=${s.sessionTimeSec}s started=${s.startedAt.toISOString()}`);

const events = await db.radiusAccounting.findMany({ where: { sessionId: s.id }, orderBy: { createdAt: "asc" } });
for (const e of events) {
  console.log(`  evt ${e.eventType} in=${e.inputOctetsMb.toFixed(2)}MB out=${e.outputOctetsMb.toFixed(2)}MB t=${e.sessionTimeSec}s anomaly=${e.anomaly ?? "-"}`);
}
const dup = events.filter((e) => e.anomaly === "DUPLICATE").length;
console.log(`duplicate-detection: ${dup} DUP event row(s) recorded (FR-RAD-008)`);

const sub = await db.subscription.findFirst({
  where: { service: { networkIdentity: "abayoj.lek1" } },
  select: { dataUsedMb: true, downloadUsedMb: true, uploadUsedMb: true, fupState: true },
});
console.log("subscription usage roll-up:", JSON.stringify(sub));

const nas = await db.nASDevice.findUnique({ where: { code: "lab-nas" }, select: { status: true, lastSeenAt: true } });
console.log(`nas lab-nas: ${nas?.status} lastSeen=${nas?.lastSeenAt?.toISOString()}`);

const rejects = await db.auditLog.count({ where: { action: "RADIUS_AUTH_REJECT" } });
console.log(`audit RADIUS_AUTH_REJECT rows: ${rejects} (from the negative auth tests)`);
await db.$disconnect();
