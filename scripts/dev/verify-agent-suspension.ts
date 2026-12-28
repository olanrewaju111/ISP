// Live probe — /agent deepening round 3: FR-AGT-003 suspension enforcement.
// Verifies the four layers that make suspending an agency actually stick:
//   (1) PATCH status change mass-revokes every live session of the agency's
//       users (revokedSessions reported in the response audit);
//   (2) a live session dies on its NEXT request (getSessionUser re-checks the
//       agency status — no trading until the 30-minute expiry);
//   (3) login of a suspended agency is 403 AGENT_INACTIVE with an audited
//       LOGIN_BLOCKED event;
//   (4) the sell rail rejects non-ACTIVE agencies directly (defense-in-depth,
//       parity with agentPurchase) — probed by calling agentSellVoucher
//       without an HTTP session.
// Restores the fixture to ACTIVE at the end; the probe user is idempotent.
// Also pins the funding money-guard parity: 3-decimal amounts are REJECTED
// (the old Math.round path silently funded a different amount than typed).
import { PrismaClient } from "../../src/lib/prisma-client";
import { hashPassword } from "@/lib/auth";
import { agentSellVoucher } from "@/lib/voucher";

const BASE = "http://localhost:3000";
const db = new PrismaClient();

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (r: Response) => { try { return await r.json(); } catch { return { ok: false }; } };
const cookieOf = (res: Response) => (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith("hfx_session="))?.split(";")[0] ?? "";
async function login(email: string, password: string) {
  const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  return { status: res.status, body: await json(res), cookie: cookieOf(res) };
}

// ---------------------------------------------------------------- fixtures
const ag2 = await db.agent.findFirst({ where: { code: "AG-002" } });
if (!ag2) throw new Error("AG-002 fixture missing");
const PROBE_EMAIL = "probe.agent@heedfx.test";
const PROBE_PW = "probe-pass-2026";
let probeUser = await db.user.findUnique({ where: { email: PROBE_EMAIL } });
if (!probeUser) {
  probeUser = await db.user.create({
    data: { email: PROBE_EMAIL, name: "Suspension Probe (AG-002)", passwordHash: await hashPassword(PROBE_PW), roleCode: "AGENT", agentId: ag2.id, status: "ACTIVE" },
  });
  console.log("probe user created (idempotent fixture, persists for re-runs)");
} else {
  await db.user.update({ where: { id: probeUser.id }, data: { agentId: ag2.id, status: "ACTIVE", roleCode: "AGENT" } });
}
const originalStatus = ag2.status;
await db.agent.update({ where: { id: ag2.id }, data: { status: "ACTIVE" } });

// ---------------------------------------------------------------- staff session
const staffLogin = await login("adebayo.ogundimu@heedfx.ng", "demo123");
check("staff login", staffLogin.status === 200 && staffLogin.cookie !== "");
const staff = { "Content-Type": "application/json", Cookie: staffLogin.cookie };

// (ACTIVE agency) login + live session work
const l1 = await login(PROBE_EMAIL, PROBE_PW);
check("ACTIVE agency: agent login → 200", l1.status === 200, l1.body?.error);
const mine = await fetch(`${BASE}/api/agents`, { headers: { Cookie: l1.cookie } }).then(json);
check("ACTIVE agency: live session works, self-scoped to AG-002",
  mine.ok === true && (mine.data?.agents?.length ?? 0) === 1 && mine.data?.agents?.[0]?.code === "AG-002",
  mine.data?.agents?.map((a: { code: string }) => a.code));

// (1) suspension mass-revokes + (2) live session dies on next request
const patchRes = await fetch(`${BASE}/api/agents/${ag2.id}`, { method: "PATCH", headers: staff, body: JSON.stringify({ status: "SUSPENDED" }) }).then(json);
check("PATCH suspend → ok", patchRes.ok === true, patchRes.error);
const auditRow = await db.auditLog.findFirst({ where: { action: "AGENT_UPDATE", entityId: ag2.id }, orderBy: { createdAt: "desc" } });
const revoked = JSON.parse(auditRow?.afterJson ?? "{}").revokedSessions ?? 0;
check("suspension revoked the agency's live sessions (audit revokedSessions ≥ 1)", revoked >= 1, { revoked });
const afterSuspend = await fetch(`${BASE}/api/agents`, { headers: { Cookie: l1.cookie } });
check("suspended agency: live session dies on next request → 401", afterSuspend.status === 401, afterSuspend.status);

// (3) login blocked
const l2 = await login(PROBE_EMAIL, PROBE_PW);
check("suspended agency: login → 403 AGENT_INACTIVE", l2.status === 403 && l2.body?.error?.code === "AGENT_INACTIVE", l2.body?.error);
const blockEvt = await db.auditLog.findFirst({ where: { action: "LOGIN_BLOCKED", actorName: PROBE_EMAIL }, orderBy: { createdAt: "desc" } });
check("login block recorded as an auth event", !!blockEvt && (blockEvt.afterJson ?? "").includes("SUSPENDED"));

// (4) sell rail rejects directly (defense-in-depth, no HTTP session)
try {
  await agentSellVoucher({ agentId: ag2.id, quantity: 1 });
  check("suspended agency: sell rail rejects (AGENT_INACTIVE)", false, "no error thrown");
} catch (err) {
  const code = (err as { code?: string }).code;
  check("suspended agency: sell rail rejects (AGENT_INACTIVE)", code === "AGENT_INACTIVE", code);
}

// funding money-guard parity (validation battery — no successful funding, no ledger pollution)
const fund = (amountNaira: unknown) => fetch(`${BASE}/api/agents`, { method: "POST", headers: staff, body: JSON.stringify({ action: "FUND_AGENT_WALLET", agentId: ag2.id, amountNaira }) }).then(json);
check("funding 100.999 (3 decimals) → 400 VALIDATION", (await fund(100.999)).error?.code === "VALIDATION");
check("funding 'abc' → 400 VALIDATION", (await fund("abc")).error?.code === "VALIDATION");
check("funding -5 → 400 VALIDATION", (await fund(-5)).error?.code === "VALIDATION");
check("funding 1e999 → 400 VALIDATION", (await fund(1e999)).error?.code === "VALIDATION");

// ---------------------------------------------------------------- restore
await db.agent.update({ where: { id: ag2.id }, data: { status: "ACTIVE" } });
const l3 = await login(PROBE_EMAIL, PROBE_PW);
check("restored ACTIVE: agent login works again", l3.status === 200, l3.body?.error);
const mine2 = await fetch(`${BASE}/api/agents`, { headers: { Cookie: l3.cookie } }).then(json);
check("restored ACTIVE: live session works again", mine2.ok === true && mine2.data?.agents?.[0]?.code === "AG-002");
await db.userSession.updateMany({ where: { userId: probeUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
if (originalStatus !== "ACTIVE") await db.agent.update({ where: { id: ag2.id }, data: { status: originalStatus } });

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
await db.$disconnect();
process.exit(failures ? 1 : 0);
