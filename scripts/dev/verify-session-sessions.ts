// Live endpoint probe — BR-045 concurrent session cap + self-service device
// sessions (RUNBOOK §36). Verifies against the RUNNING dev server:
//   1. staff login cap: 6th login evicts exactly 1 oldest session (cap 5),
//      the evicted token 401s on /api/auth/me, the current one still works;
//   2. customer login cap: with 8 seeded live sessions, the next login evicts
//      exactly 1 (cap 8) and the response DISCLOSES the count;
//   3. GET /api/mobile/auth/sessions: own rows only, current flag exact,
//      no token material in the payload, cap echoed;
//   4. REVOKE_ONE: own-current → explicit VALIDATION, unknown/foreign ids →
//      indistinguishable 404 (no session-id enumeration);
//   5. REVOKE_OTHERS: every other live session dies, the caller's session
//      survives (self-lockout bug class), current follows the newest token;
//   6. audit trail: PORTAL_LOGIN (evictedSessions), PORTAL_SESSION_REVOKE,
//      PORTAL_SESSIONS_REVOKE_OTHERS rows exist.
// Dedicated probe identity — the demo customer's data is only READ (its
// session id serves as the foreign-id fixture); the SUPER_ADMIN staff probe
// is the documented demo credential (ceiling-live-test convention).
import { PrismaClient } from "../../src/lib/prisma-client";
import { hashSessionToken } from "@/lib/session-token";
import { hashCustomerPassword } from "@/lib/customer-auth";

const BASE = "http://localhost:3000";
const db = new PrismaClient();
const PROBE_EMAIL = "probe.sessions@heedfx.test";
const PROBE_PASS = "probe-pass-2026";
const STAFF_EMAIL = "adebayo.ogundimu@heedfx.ng";
const STAFF_PASS = "demo123";

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (res: Response) => { try { return await res.json(); } catch { return { ok: false, error: { code: "UNPARSEABLE" } }; } };
// Rate-limit-aware POST: the limiter windows (60s logins, 10min portal-sessions)
// are shared across re-runs of this script — on 429 wait out the disclosed
// window once and retry instead of failing the check for harness reasons.
const post = async (path: string, body: unknown, auth?: Record<string, string>): Promise<Response> => {
  let res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ?? {}) }, body: JSON.stringify(body) });
  // Peek on a CLONE — the caller still needs the original body + headers.
  const j = await res.clone().json().catch(() => ({ ok: false, error: { code: "UNPARSEABLE" } }));
  if (!j.ok && j.error?.code === "RATE_LIMITED") {
    await new Promise((r) => setTimeout(r, 6100));
    res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ?? {}) }, body: JSON.stringify(body) });
  }
  return res;
};

// ---------------------------------------------------------------- fixture
// Probe customer/portal user, idempotent. Any pre-existing probe sessions are
// revoked so the eviction counts are deterministic.
const account = await db.customerAccount.upsert({
  where: { accountNumber: "HFX-A-PS01" },
  create: {
    accountNumber: "HFX-A-PS01",
    billingMode: "PREPAID",
    customer: { create: { code: "HFX-C-PS01", name: "BR-045 Session Probe", type: "HOTSPOT", email: PROBE_EMAIL, notes: "Dedicated probe identity (RUNBOOK §36) — never a real customer" } },
  },
  update: {},
  include: { customer: true },
});
const portalUser = await db.customerPortalUser.upsert({
  where: { email: PROBE_EMAIL },
  create: { email: PROBE_EMAIL, passwordHash: await hashCustomerPassword(PROBE_PASS), customerAccountId: account.id },
  update: { status: "ACTIVE" },
});
await db.customerSession.updateMany({ where: { portalUserId: portalUser.id, revokedAt: null }, data: { revokedAt: new Date() } });

// Seed 8 live sessions, d1 the oldest … d8 the newest (cap is 8 → next login evicts exactly d1).
const seedNow = Date.now();
for (let i = 1; i <= 8; i++) {
  await db.customerSession.create({
    data: {
      token: hashSessionToken(`seed-br045-${seedNow}-${i}`),
      portalUserId: portalUser.id,
      deviceLabel: `BR-045 seed device ${i}`,
      ipAddress: `10.66.0.${i}`,
      createdAt: new Date(seedNow - (100 - i) * 60000),
      expiresAt: new Date(seedNow + 14 * 86400000),
    },
  });
}
const seeded = await db.customerSession.count({ where: { portalUserId: portalUser.id, revokedAt: null } });
check("fixture: 8 live probe sessions seeded", seeded === 8, seeded);

// ================================================================ 1. staff cap
// The staff plane authenticates via httpOnly COOKIE (currentUser reads
// SESSION_COOKIE only — no Bearer). Capture each login's Set-Cookie.
await db.userSession.updateMany({ where: { user: { email: STAFF_EMAIL }, revokedAt: null }, data: { revokedAt: new Date() } });
const staffCookies: string[] = [];
let staffEvictions = 0;
for (let i = 1; i <= 6; i++) {
  const res = await post("/api/auth/login", { email: STAFF_EMAIL, password: STAFF_PASS });
  const r = await json(res);
  const setc = res.headers.get("set-cookie");
  if (r.ok) {
    staffCookies.push(setc?.split(";")[0] ?? "");
    staffEvictions = r.data.evictedSessions as number;
  }
  check(`staff login #${i} ok`, r.ok === true, r.error);
}
check("staff cap: 6th login disclosed evictedSessions === 1", staffEvictions === 1, staffEvictions);
const meEvicted = await fetch(`${BASE}/api/auth/me`, { headers: { Cookie: staffCookies[0] } }).then(json);
check("staff cap: evicted (oldest) session is dead on /api/auth/me", meEvicted.ok === true && meEvicted.data?.user === null, meEvicted);
const meCurrent = await fetch(`${BASE}/api/auth/me`, { headers: { Cookie: staffCookies[5] } }).then(json);
check("staff cap: newest (current) session still authenticates", meCurrent.ok === true && (meCurrent.data?.user?.email ?? "") === STAFF_EMAIL, meCurrent);

// ================================================================ 2. customer cap
const login1 = await post("/api/mobile/auth/login", { email: PROBE_EMAIL, password: PROBE_PASS, deviceLabel: "Heedfx web portal" }).then(json);
check("customer login #1 ok", login1.ok === true, login1.error);
check("customer cap: login disclosed evictedSessions === 1 (8 seeded + 1 new vs cap 8)", login1.ok && login1.data.evictedSessions === 1, login1.data?.evictedSessions);
const auth1 = { "Content-Type": "application/json", Authorization: `Bearer ${login1.data?.token}` };

const d1alive = await db.customerSession.count({ where: { portalUserId: portalUser.id, deviceLabel: "BR-045 seed device 1", revokedAt: null } });
check("customer cap: OLDEST seeded session (d1) was revoked", d1alive === 0, d1alive);
const d8row = await db.customerSession.findFirst({ where: { portalUserId: portalUser.id, deviceLabel: "BR-045 seed device 8", revokedAt: null } });
check("customer cap: newest seeded session (d8) survives", d8row !== null && d8row.revokedAt === null);
const activeCount = await db.customerSession.count({ where: { portalUserId: portalUser.id, revokedAt: null } });
check("customer cap: exactly 8 live sessions after eviction", activeCount === 8, activeCount);

// ================================================================ 3. GET shape
const list1 = await fetch(`${BASE}/api/mobile/auth/sessions`, { headers: auth1 }).then(json);
check("sessions list ok", list1.ok === true, list1.error);
check("sessions list echoes cap 8", list1.data?.cap === 8, list1.data?.cap);
const rows1: { id: string; deviceLabel: string | null; ipAddress: string | null; current: boolean }[] = list1.data?.sessions ?? [];
check("sessions list has exactly 8 rows", rows1.length === 8, rows1.length);
check("exactly one row flagged current (the login that just minted)", rows1.filter((r) => r.current).length === 1 && rows1.find((r) => r.current)?.deviceLabel === "Heedfx web portal", rows1.filter((r) => r.current));
check("no token material in the payload", rows1.every((r) => !("token" in r) && !("tokenHash" in r)));
check("rows carry device label + IP + stamps only", rows1.every((r) => ["id", "deviceLabel", "ipAddress", "createdAt", "expiresAt", "current"].every((k) => k in r)));

// ================================================================ 4. REVOKE_ONE guards
const currentRow = rows1.find((r) => r.current)!;
const revokeCurrent = await post("/api/mobile/auth/sessions", { action: "REVOKE_ONE", sessionId: currentRow.id }, auth1).then(json);
check("revoking the CURRENT session is refused with explicit copy (use sign out)", revokeCurrent.ok === false && revokeCurrent.error?.code === "VALIDATION", revokeCurrent.error);
const revokeForeign = await post("/api/mobile/auth/sessions", { action: "REVOKE_ONE", sessionId: "nonexistent00000000000000ff" }, auth1).then(json);
check("unknown session id is an indistinguishable 404", revokeForeign.ok === false && revokeForeign.error?.code === "NOT_FOUND", revokeForeign.error);
// Cross-user isolation: the DEMO customer's session id must behave exactly
// like an unknown id (read-only use of the demo identity).
const demoUser = await db.customerPortalUser.findUnique({ where: { email: "demo.customer@heedfx.test" }, select: { id: true } });
let foreignId: string | null = null;
if (demoUser) {
  // Prefer a LIVE foreign row: a revoked historical row proves nothing — its
  // revokedAt predates the call (seen when the demo customer's session was
  // signed out in an earlier round, leaving a revoked row behind). The
  // create-fallback below still covers the no-rows case.
  const demoSession = await db.customerSession.findFirst({ where: { portalUserId: demoUser.id, revokedAt: null } });
  foreignId = demoSession?.id ?? (await db.customerSession.create({
    data: { token: hashSessionToken(`br045-foreign-${seedNow}`), portalUserId: demoUser.id, deviceLabel: "isolation fixture", expiresAt: new Date(seedNow + 86400000) },
  })).id;
}
if (foreignId) {
  const crossUser = await post("/api/mobile/auth/sessions", { action: "REVOKE_ONE", sessionId: foreignId }, auth1).then(json);
  check("another USER's session id is the same 404 (no enumeration, nothing touched)", crossUser.ok === false && crossUser.error?.code === "NOT_FOUND", crossUser.error);
  const untouched = await db.customerSession.findUnique({ where: { id: foreignId } });
  check("foreign session row was NOT modified", untouched?.revokedAt === null, untouched?.revokedAt);
} else {
  console.log("SKIP  cross-user isolation fixture (no demo portal user)");
}

// ================================================================ 5. REVOKE_OTHERS
const others = await post("/api/mobile/auth/sessions", { action: "REVOKE_OTHERS" }, auth1).then(json);
check("REVOKE_OTHERS revoked exactly the 7 non-current sessions", others.ok && others.data.revoked === 7, others.data);
const afterOthers = await fetch(`${BASE}/api/mobile/auth/sessions`, { headers: auth1 }).then(json);
check("after REVOKE_OTHERS only the caller's session is live", afterOthers.ok && afterOthers.data.sessions.length === 1 && afterOthers.data.sessions[0].current === true, afterOthers.data?.sessions?.length);
const me1 = await fetch(`${BASE}/api/mobile/home`, { headers: auth1 }).then(json);
check("caller session survives sign-out-everywhere (no self-lockout)", me1.ok === true, me1.error);

// Login #2 — the cap is already satisfied, so the disclosure must be 0; the
// NEW token becomes "current" and the OLD one becomes "other".
const login2 = await post("/api/mobile/auth/login", { email: PROBE_EMAIL, password: PROBE_PASS, deviceLabel: "Heedfx web portal" }).then(json);
check("customer login #2 ok with evictedSessions === 0 (at cap, not over)", login2.ok && login2.data.evictedSessions === 0, login2.data?.evictedSessions);
const auth2 = { "Content-Type": "application/json", Authorization: `Bearer ${login2.data?.token}` };
// Successful REVOKE_ONE: from the new session, the login-#1 session is just
// "another device" — one id, one revocation, current (login #2) untouched.
const revokeOld = await post("/api/mobile/auth/sessions", { action: "REVOKE_ONE", sessionId: currentRow.id }, auth2).then(json);
check("REVOKE_ONE success: old current session revoked, new current kept", revokeOld.ok && revokeOld.data.revoked === 1, revokeOld);
const trimOld = await post("/api/mobile/auth/sessions", { action: "REVOKE_OTHERS" }, auth2).then(json);
check("REVOKE_OTHERS at already-clean state is an honest no-op (revoked 0)", trimOld.ok && trimOld.data.revoked === 0, trimOld.data);
const meOld = await fetch(`${BASE}/api/mobile/home`, { headers: auth1 }).then(json);
check("old (revoked) token is dead on the next request", meOld.ok === false && meOld.error?.code === "UNAUTHENTICATED", meOld.error);
const me2 = await fetch(`${BASE}/api/mobile/home`, { headers: auth2 }).then(json);
check("newest token still authenticates after both revocations", me2.ok === true, me2.error);

// ================================================================ 6. audit trail
const audits = await db.auditLog.findMany({
  where: { actorName: PROBE_EMAIL, action: { in: ["PORTAL_LOGIN", "PORTAL_SESSION_REVOKE", "PORTAL_SESSIONS_REVOKE_OTHERS"] } },
  orderBy: { createdAt: "desc" },
  take: 20,
});
const loginAuditEvicted = audits.some((a) => a.action === "PORTAL_LOGIN" && JSON.parse(a.afterJson ?? "{}").evictedSessions === 1);
const loginAuditZero = audits.some((a) => a.action === "PORTAL_LOGIN" && JSON.parse(a.afterJson ?? "{}").evictedSessions === 0);
check("PORTAL_LOGIN audit carries the eviction disclosure (1 when evicting, 0 when at cap)", loginAuditEvicted && loginAuditZero, audits.filter((a) => a.action === "PORTAL_LOGIN").map((a) => a.afterJson));
check("PORTAL_SESSIONS_REVOKE_OTHERS audits exist", audits.some((a) => a.action === "PORTAL_SESSIONS_REVOKE_OTHERS"));
check("PORTAL_SESSION_REVOKE audit rows exist", audits.some((a) => a.action === "PORTAL_SESSION_REVOKE"));

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
