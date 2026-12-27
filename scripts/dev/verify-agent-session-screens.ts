// Live endpoint probe — BR-045 staff/agent-plane self-service session screen
// (RUNBOOK §37: the §36 customer "Devices & sign-in" screen folded into the
// agent portal via GET/POST /api/auth/sessions + the AgentSessionsCard).
// Verifies against the RUNNING dev server:
//   1. GET shape: cap 5 echoed, own rows only, exactly one current, no token
//      material, customer-parity row shape;
//   2. REVOKE_ONE guards: own-current → explicit VALIDATION, unknown AND
//      foreign-user ids → indistinguishable 404 (row provably untouched);
//   3. REVOKE_ONE success path: old device revoked, its cookie dead on the
//      next /api/auth/me, newest cookie still authenticates;
//   4. REVOKE_OTHERS: every other live session dies, the caller's session
//      survives (no self-lockout), a second call is an honest 0 no-op;
//   5. audit trail: SESSION_REVOKE_SELF / SESSIONS_REVOKE_OTHERS_SELF rows
//      with actorType AGENT (staff-plane audit helper, role-resolved);
//   6. staff-plane parity: the same route serves a console staff login with
//      the same cap echo and current flag.
// Dedicated probe discipline: the DEMO AGENT credential is used for the
// self-service mutation flow (its own sessions are the fixture — harness
// convention, matches the §36 staff-cap checks); the demo STAFF user's row
// serves as the read-only foreign-id fixture; the demo staff login is a
// GET-only parity check.
import { PrismaClient } from "../../src/lib/prisma-client";
import { hashSessionToken } from "@/lib/session-token";

const BASE = "http://localhost:3000";
const db = new PrismaClient();
const AGENT_EMAIL = "agent.freedomnet@heedfx.ng";
const AGENT_PASS = "demo123";
const STAFF_EMAIL = "adebayo.ogundimu@heedfx.ng";
const STAFF_PASS = "demo123";

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (res: Response) => { try { return await res.json(); } catch { return { ok: false, error: { code: "UNPARSEABLE" } }; } };
// Rate-limit-aware POST: the limiter windows (60s logins, 10min staff-sessions)
// are shared across re-runs of this script — on 429 wait out the window once
// and retry instead of failing the check for harness reasons.
const post = async (path: string, body: unknown, cookie?: string): Promise<Response> => {
  let res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  // Peek on a CLONE — the caller still needs the original body + headers.
  const j = await res.clone().json().catch(() => ({ ok: false, error: { code: "UNPARSEABLE" } }));
  if (!j.ok && j.error?.code === "RATE_LIMITED") {
    await new Promise((r) => setTimeout(r, 6100));
    res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  }
  return res;
};
const get = async (path: string, cookie?: string) =>
  fetch(`${BASE}${path}`, { headers: cookie ? { Cookie: cookie } : {} }).then(json);

// ---------------------------------------------------------------- fixture
const agentUser = await db.user.findUnique({ where: { email: AGENT_EMAIL } });
if (!agentUser || agentUser.roleCode !== "AGENT") {
  console.log(`FAIL  fixture: demo agent user ${AGENT_EMAIL} (role AGENT) not found`);
  await db.$disconnect();
  process.exit(1);
}
// Deterministic eviction counts: the probe owns its own session rows.
await db.userSession.updateMany({ where: { userId: agentUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
const staffUser = await db.user.findUnique({ where: { email: STAFF_EMAIL } });
if (!staffUser) {
  console.log(`FAIL  fixture: demo staff user ${STAFF_EMAIL} not found`);
  await db.$disconnect();
  process.exit(1);
}
// Foreign fixture: one live session row owned by ANOTHER user (read-only use).
const seedNow = Date.now();
const foreignRow = await db.userSession.create({
  data: {
    token: hashSessionToken(`br045-agent-foreign-${seedNow}`),
    userId: staffUser.id,
    userAgent: "BR-045 foreign fixture (demo staff)",
    ipAddress: "10.77.0.9",
    expiresAt: new Date(seedNow + 86_400_000),
  },
});
// Two extra agent devices so the list has non-current rows with known labels.
for (const [i, ua] of ["BR-045 agent seed device A", "BR-045 agent seed device B"].entries()) {
  await db.userSession.create({
    data: {
      token: hashSessionToken(`br045-agent-seed-${seedNow}-${i}`),
      userId: agentUser.id,
      userAgent: ua,
      ipAddress: `10.77.0.${i + 1}`,
      createdAt: new Date(seedNow - (50 - i * 10) * 1000),
      expiresAt: new Date(seedNow + 3_600_000),
    },
  });
}
check("fixture: 2 agent seed sessions + 1 foreign staff session live",
  (await db.userSession.count({ where: { userId: agentUser.id, revokedAt: null } })) === 2
  && (await db.userSession.findUnique({ where: { id: foreignRow.id }, select: { revokedAt: true } }))?.revokedAt === null);

const auditBefore = await db.auditLog.count({ where: { action: { in: ["SESSION_REVOKE_SELF", "SESSIONS_REVOKE_OTHERS_SELF"] } } });

// ============================================================ 1. agent logins
const agentCookies: string[] = [];
for (let i = 1; i <= 2; i++) {
  const res = await post("/api/auth/login", { email: AGENT_EMAIL, password: AGENT_PASS });
  const r = await json(res);
  check(`agent login #${i} ok (evictedSessions === 0)`, r.ok === true && r.data?.evictedSessions === 0, r.error ?? r.data);
  agentCookies.push(res.headers.get("set-cookie")?.split(";")[0] ?? "");
}
const [c1, c2] = agentCookies;

// ============================================================ 2. GET shape
const list = await get("/api/auth/sessions", c2);
check("agent GET sessions ok", list.ok === true, list.error);
check("agent GET echoes cap 5", list.data?.cap === 5, list.data?.cap);
const rows: { id: string; deviceLabel: string | null; ipAddress: string | null; createdAt: string; expiresAt: string; current: boolean }[] = list.data?.sessions ?? [];
check("agent GET lists exactly 4 live rows (2 seeds + 2 logins)", rows.length === 4, rows.length);
check("exactly one row flagged current (the newest login)", rows.filter((r) => r.current).length === 1, rows.filter((r) => r.current));
check("seeded device labels surface in the list",
  rows.some((r) => r.deviceLabel === "BR-045 agent seed device A") && rows.some((r) => r.deviceLabel === "BR-045 agent seed device B"),
  rows.map((r) => r.deviceLabel));
check("no token material in the payload", rows.every((r) => !("token" in r) && !("tokenHash" in r)));
check("rows carry device + IP + stamps + current only",
  rows.every((r) => ["id", "deviceLabel", "ipAddress", "createdAt", "expiresAt", "current"].every((k) => k in r) && Object.keys(r).length === 6));
check("ownership: every row belongs to the demo agent (no foreign leak)",
  (await db.userSession.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { userId: true } })).every((s) => s.userId === agentUser.id));

// ======================================================== 3. REVOKE_ONE guards
const currentRow = rows.find((r) => r.current)!;
// Login #1's row = whatever login #1's own cookie sees as current (robust —
// the harness UA may or may not be recorded, so never infer it from labels).
const list1 = await get("/api/auth/sessions", c1);
const oldRow = list1.data?.sessions?.find((r: { current: boolean }) => r.current);
const revokeCurrent = await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: currentRow.id }, c2).then(json);
check("revoking the CURRENT sign-in is refused with explicit copy (use sign out)", revokeCurrent.ok === false && revokeCurrent.error?.code === "VALIDATION", revokeCurrent.error);
const revokeUnknown = await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: "nonexistent00000000000000ff" }, c2).then(json);
check("unknown session id is an indistinguishable 404", revokeUnknown.ok === false && revokeUnknown.error?.code === "NOT_FOUND", revokeUnknown.error);
const revokeForeign = await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: foreignRow.id }, c2).then(json);
check("another USER's session id is the same 404 (no enumeration)", revokeForeign.ok === false && revokeForeign.error?.code === "NOT_FOUND", revokeForeign.error);
const foreignAfter = await db.userSession.findUnique({ where: { id: foreignRow.id }, select: { revokedAt: true } });
check("foreign session row was NOT modified", foreignAfter?.revokedAt === null, foreignAfter?.revokedAt);

// ==================================================== 4. REVOKE_ONE success
const revokeOld = await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: oldRow.id }, c2).then(json);
check("REVOKE_ONE success: old device revoked, current kept", revokeOld.ok === true && revokeOld.data?.revoked === 1, revokeOld);
const meOld = await get("/api/auth/me", c1);
check("revoked device's cookie is dead on the next /api/auth/me", meOld.ok === true && meOld.data?.user === null, meOld.data?.user);
const me2 = await get("/api/auth/me", c2);
check("newest cookie still authenticates", me2.ok === true && me2.data?.user?.email === AGENT_EMAIL, me2.data?.user?.email);

// ======================================================== 5. REVOKE_OTHERS
const others = await post("/api/auth/sessions", { action: "REVOKE_OTHERS" }, c2).then(json);
check("REVOKE_OTHERS revoked exactly the 2 seed devices", others.ok === true && others.data?.revoked === 2, others.data);
const afterOthers = await get("/api/auth/sessions", c2);
check("after REVOKE_OTHERS only the caller's session is live", afterOthers.ok === true && afterOthers.data?.sessions?.length === 1 && afterOthers.data.sessions[0].current === true, afterOthers.data?.sessions?.length);
const noop = await post("/api/auth/sessions", { action: "REVOKE_OTHERS" }, c2).then(json);
check("REVOKE_OTHERS at already-clean state is an honest no-op (revoked 0)", noop.ok === true && noop.data?.revoked === 0, noop.data);
const badAction = await post("/api/auth/sessions", { action: "NUKE_EVERYTHING" }, c2).then(json);
check("unknown action rejected with VALIDATION", badAction.ok === false && badAction.error?.code === "VALIDATION", badAction.error);

// ============================================================ 6. audit trail
const audits = await db.auditLog.findMany({
  where: { action: { in: ["SESSION_REVOKE_SELF", "SESSIONS_REVOKE_OTHERS_SELF"] } },
  orderBy: { createdAt: "desc" },
  take: 10,
});
const auditAfter = await db.auditLog.count({ where: { action: { in: ["SESSION_REVOKE_SELF", "SESSIONS_REVOKE_OTHERS_SELF"] } } });
check("audit rows written this run (delta ≥ 3)", auditAfter - auditBefore >= 3, { before: auditBefore, after: auditAfter });
check("SESSION_REVOKE_SELF row carries actorType AGENT + device metadata",
  audits.some((a) => {
    if (a.action !== "SESSION_REVOKE_SELF" || a.actorType !== "AGENT") return false;
    try { const after = JSON.parse(a.afterJson ?? ""); return "ip" in after && "device" in after; } catch { return false; }
  }),
  audits.find((a) => a.action === "SESSION_REVOKE_SELF"));
// BOTH calls audit: the real sign-out (revoked 2) AND the honest no-op (0).
check("SESSIONS_REVOKE_OTHERS_SELF audits disclose revoked count + keptCurrent (2 and 0)",
  audits.some((a) => {
    if (a.action !== "SESSIONS_REVOKE_OTHERS_SELF" || a.actorType !== "AGENT") return false;
    try { const j = JSON.parse(a.afterJson ?? "{}"); return j.revoked === 2 && j.keptCurrent === true; } catch { return false; }
  }) && audits.some((a) => {
    if (a.action !== "SESSIONS_REVOKE_OTHERS_SELF" || a.actorType !== "AGENT") return false;
    try { const j = JSON.parse(a.afterJson ?? "{}"); return j.revoked === 0 && j.keptCurrent === true; } catch { return false; }
  }),
  audits.filter((a) => a.action === "SESSIONS_REVOKE_OTHERS_SELF").map((a) => a.afterJson));

// ==================================================== 7. staff-plane parity
const staffRes = await post("/api/auth/login", { email: STAFF_EMAIL, password: STAFF_PASS });
const staffLogin = { j: await json(staffRes), cookie: staffRes.headers.get("set-cookie")?.split(";")[0] };
check("staff parity login ok", staffLogin.j.ok === true, staffLogin.j.error);
const staffList = await get("/api/auth/sessions", staffLogin.cookie);
check("staff GET on the same route: cap 5 echoed, current flag present",
  staffList.ok === true && staffList.data?.cap === 5 && Array.isArray(staffList.data?.sessions) && staffList.data.sessions.filter((s: { current: boolean }) => s.current).length === 1,
  staffList.data?.cap);
const staffSelfRefuse = await post("/api/auth/sessions", { action: "REVOKE_ONE", sessionId: staffList.data?.sessions?.find((s: { current: boolean }) => s.current)?.id }, staffLogin.cookie).then(json);
check("staff plane: revoking own current session refused the same way", staffSelfRefuse.ok === false && staffSelfRefuse.error?.code === "VALIDATION", staffSelfRefuse.error);

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
