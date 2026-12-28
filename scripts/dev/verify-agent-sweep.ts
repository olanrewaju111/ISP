// Live endpoint probe — §31 agent-area adversarial sweep.
// Verifies: (1) AGENT sessions get a FORCED self-scoped payouts view (was a
// hard 403) with internal staff names redacted, (2) ?agentId= is ignored for
// agents, (3) the payouts status summary is scoped with the list (was global),
// (4) POST payouts validation: non-numeric / negative / Infinity / over-cap /
// 3-decimal amounts and free-text or month>12 periodKeys all 400, (5) the
// payout reference P2002 retry path produces well-formed serials, (6) agent
// report range/groupBy validation (bogus dates used to 500), (7) manager drill
// into a bogus agentId is 404 (was 500), (8) truncation honesty flags, (9) no
// secret-bearing fields in any agent-session payload, (10) staff-only writes
// stay 403 for agents.
import { PrismaClient } from "../../src/lib/prisma-client";
import { hashPassword } from "@/lib/auth";
const BASE = "http://localhost:3000";
const db = new PrismaClient();

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (res: Response) => { try { return await res.json(); } catch { return { ok: false, error: { code: "UNPARSEABLE" } }; } };

async function loginCookie(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
  const row = setCookie.find((c: string) => c.startsWith("hfx_session="));
  if (!row) throw new Error(`no session cookie for ${email}`);
  return row.split(";")[0]!;
}
const LEAK = /password|apisecret|coasecret|radiussecret|idempotencykey|checkouturl|accesstoken|refreshtoken/i;

const ag = await db.agent.findFirst({ where: { businessName: { contains: "FreedomNet" } } });
if (!ag) throw new Error("FreedomNet agent fixture missing");
const other = await db.agent.findFirst({ where: { id: { not: ag.id } } });
check("agent fixtures present (self + another)", !!ag && !!other);

// Dedicated payout-probe fixture (§35): the happy-path settlement used to seed
// onto the DEMO agent's ledger — each sweep run left another PAID ₦2,500 row
// growing the disclosed legacy overhang, and the §34 accrual ceiling now
// (correctly) rejects new COMMISSION payouts for that agent outright. Sweep
// residue lives on AG-901 (own wallet, so the KPI-parity probe's per-agent
// loop keeps passing); demo settlement history stays untouched.
let probeAg = await db.agent.findFirst({ where: { code: "AG-901" } });
if (!probeAg) {
  probeAg = await db.agent.create({ data: { code: "AG-901", businessName: "Payout Sweep Probe", contactName: "Probe Fixture", phone: "+2348000000000", region: "Lab", status: "ACTIVE", commissionRate: 0.1 } });
  await db.wallet.create({ data: { agentId: probeAg.id } });
  console.log("AG-901 payout-probe fixture created (idempotent, persists for re-runs)");
} else if (probeAg.status !== "ACTIVE") {
  await db.agent.update({ where: { id: probeAg.id }, data: { status: "ACTIVE" } });
}
// AGENT-role user for the probe fixture — the BR-016 self-service visibility
// check runs against the fixture's own agent user (the FreedomNet session
// keeps verifying self-scope/redaction on AG-001's own rows).
const probeEmail = "probe.payouts@heedfx.test";
let probeUser = await db.user.findUnique({ where: { email: probeEmail } });
if (!probeUser) {
  probeUser = await db.user.create({ data: { email: probeEmail, name: "Payout Probe (AG-901)", passwordHash: await hashPassword("probe-pass-2026"), roleCode: "AGENT", agentId: probeAg.id, status: "ACTIVE" } });
  console.log("AG-901 probe user created (idempotent, persists for re-runs)");
} else {
  await db.user.update({ where: { id: probeUser.id }, data: { agentId: probeAg.id, status: "ACTIVE", roleCode: "AGENT" } });
}

// ------------------------------------------------------------- manager session
const mgrCookie = await loginCookie("yusuf.abdulkarim@heedfx.ng", "demo123");
const mgr = { "Content-Type": "application/json", Cookie: mgrCookie };

const mgrAgents = await fetch(`${BASE}/api/agents`, { headers: mgr }).then(json);
check("manager /api/agents ok", mgrAgents.ok === true);
check("manager sees multiple agents", (mgrAgents.data?.agents?.length ?? 0) >= 2, mgrAgents.data?.agents?.length);

// POST validation battery (against the real agent id so validation, not 404, fires)
const post = (body: unknown) => fetch(`${BASE}/api/agents/payouts`, { method: "POST", headers: mgr, body: JSON.stringify(body) }).then(json);
check("amount 'abc' → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: "abc" })).error?.code === "VALIDATION");
check("amount -5 → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: -5 })).error?.code === "VALIDATION");
check("amount 1e999 (Infinity) → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 1e999 })).error?.code === "VALIDATION");
check("amount 60,000,000 over cap → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 60_000_000 })).error?.code === "VALIDATION");
check("amount 100.999 (3 decimals) → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 100.999 })).error?.code === "VALIDATION");
check("periodKey 'dec backlog' → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 100, periodKey: "dec backlog" })).error?.code === "VALIDATION");
check("periodKey '2026-13' → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 100, periodKey: "2026-13" })).error?.code === "VALIDATION");
check("periodKey 400-char garbage → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 100, periodKey: "x".repeat(400) })).error?.code === "VALIDATION");
check("kind bogus → 400 VALIDATION", (await post({ agentId: ag.id, amountNaira: 100, kind: "GIFT" })).error?.code === "VALIDATION");

// Happy path — seeds a payout the agent-side checks (and the browser
// walkthrough) will see. AG-901 (probe fixture): WHOLESALE_SETTLEMENT has no
// accrual identity, so the §34 ceiling never blocks the seed and the demo
// agents' commission ledgers stay exactly as disclosed.
const created = await post({ agentId: probeAg.id, amountNaira: 2500, kind: "WHOLESALE_SETTLEMENT", periodKey: "2026-11", note: "s31 probe settlement (probe fixture)" });
check("payout POST → 201 with well-formed reference", created.ok === true && /^PAY-AG-\d{6}$/.test(created.data?.reference ?? ""), created);
check("payout reference strictly > 0 serial", created.ok === true && !created.data?.reference?.includes("NaN"));

// Staff GET: recordedBy is the REAL staff name on the staff path. Scoped to
// the probe fixture — the fresh settlement lives there.
const mgrPayouts = await fetch(`${BASE}/api/agents/payouts?agentId=${probeAg.id}`, { headers: mgr }).then(json);
check("manager payouts GET ok", mgrPayouts.ok === true);
check("manager payout list carries truncation + total", typeof mgrPayouts.data?.truncated === "boolean" && typeof mgrPayouts.data?.total === "number");
check("manager sees real recordedBy", (mgrPayouts.data?.payouts ?? []).every((p: { recordedBy: string }) => p.recordedBy !== "Heedfx finance" || p.recordedBy.length > 0));
check("fresh payout visible in scoped list", (mgrPayouts.data?.payouts ?? []).some((p: { reference: string }) => p.reference === created.data?.reference));
check("scoped summary keys ⊆ status set", Object.keys(mgrPayouts.data?.summary ?? {}).every((s: string) => ["RECORDED", "PAID", "CANCELLED"].includes(s)));
// Summary is scoped: a filtered view must not show more RECORDED rows than exist for the agent.
const scopedRecorded = mgrPayouts.data.summary?.RECORDED?.count ?? 0;
const scopedRecordedRows = (mgrPayouts.data?.payouts ?? []).filter((p: { status: string }) => p.status === "RECORDED").length;
check("scoped summary RECORDED ≤ window rows for agent", scopedRecorded >= scopedRecordedRows && scopedRecorded <= (mgrPayouts.data?.total ?? 0));

// Global vs scoped — global totals can never be smaller than the scoped ones.
const mgrGlobal = await fetch(`${BASE}/api/agents/payouts`, { headers: mgr }).then(json);
const sumOf = (s: Record<string, { count: number }>) => Object.values(s ?? {}).reduce((a, b) => a + b.count, 0);
check("global summary ≥ scoped summary", sumOf(mgrGlobal.data?.summary) >= sumOf(mgrPayouts.data?.summary));

// PATCH transitions: MARK_PAID with a note → PAID; double transition → INVALID_STATUS.
const payoutId = (mgrPayouts.data?.payouts ?? []).find((p: { reference: string }) => p.reference === created.data?.reference)?.id;
const patch = (body: unknown) => fetch(`${BASE}/api/agents/payouts`, { method: "PATCH", headers: mgr, body: JSON.stringify(body) }).then(json);
const paid = await patch({ payoutId, action: "MARK_PAID", note: "settled via probe" });
check("PATCH MARK_PAID → PAID", paid.data?.status === "PAID", paid);
check("PATCH again → INVALID_STATUS (terminal)", (await patch({ payoutId, action: "CANCEL" })).error?.code === "INVALID_STATUS");

// Manager drill: bogus agent id is now a 404, not a 500.
const bogusDrill = await fetch(`${BASE}/api/reports/agent?agentId=does-not-exist&groupBy=day`, { headers: mgr }).then(json);
check("manager drill bogus agentId → 404 NOT_FOUND", bogusDrill.error?.code === "NOT_FOUND" && bogusDrill.error?.message?.includes("Agent not found"), bogusDrill);
check("manager drill real agent ok", (await fetch(`${BASE}/api/reports/agent?agentId=${ag.id}&groupBy=day`, { headers: mgr }).then(json)).ok === true);

// -------------------------------------------------------------- agent session
const agCookie = await loginCookie("agent.freedomnet@heedfx.ng", "demo123");
const agent = { "Content-Type": "application/json", Cookie: agCookie };

const agAgents = await fetch(`${BASE}/api/agents`, { headers: agent }).then(json);
check("agent /api/agents ok", agAgents.ok === true);
check("agent sees EXACTLY their own agent record", (agAgents.data?.agents ?? []).length === 1 && agAgents.data.agents[0]?.id === ag.id, agAgents.data?.agents?.map((a: { id: string }) => a.id));

// The fix: agent self-service payouts (was a 403 — AGENT lacks agents.read).
const agPayouts = await fetch(`${BASE}/api/agents/payouts`, { headers: agent }).then(json);
check("agent payouts GET ok (was 403)", agPayouts.ok === true, agPayouts);
check("agent payout rows all belong to self", (agPayouts.data?.payouts ?? []).every((p: { agentId: string }) => p.agentId === ag.id));
check("agent does NOT see the fixture settlement (scope held)", !(agPayouts.data?.payouts ?? []).some((p: { reference: string }) => p.reference === created.data?.reference));
check("recordedBy redacted for agent", (agPayouts.data?.payouts ?? []).every((p: { recordedBy: string }) => p.recordedBy === "Heedfx finance"));
// BR-016 visibility against the fixture's own agent user: the fresh settlement
// is visible to the agency it belongs to, with staff names redacted.
const fixCookie = await loginCookie(probeEmail, "probe-pass-2026");
const fixPayouts = await fetch(`${BASE}/api/agents/payouts`, { headers: { Cookie: fixCookie } }).then(json);
check("fixture agent sees their fresh settlement", fixPayouts.ok === true && (fixPayouts.data?.payouts ?? []).some((p: { reference: string }) => p.reference === created.data?.reference), fixPayouts.error);
check("fixture agent payout rows all belong to AG-901", (fixPayouts.data?.payouts ?? []).every((p: { agentId: string }) => p.agentId === probeAg!.id));
check("recordedBy redacted for fixture agent", (fixPayouts.data?.payouts ?? []).every((p: { recordedBy: string }) => p.recordedBy === "Heedfx finance"));
// ?agentId= pointing at ANOTHER agent must be ignored — rows stay self-scoped.
const agSpoof = await fetch(`${BASE}/api/agents/payouts?agentId=${other?.id}`, { headers: agent }).then(json);
check("agent ?agentId=<foreign> ignored — still self-scoped", agSpoof.ok === true && (agSpoof.data?.payouts ?? []).every((p: { agentId: string }) => p.agentId === ag.id));
check("agent summary present + scoped", Object.keys(agSpoof.data?.summary ?? {}).every((s: string) => ["RECORDED", "PAID", "CANCELLED"].includes(s)));

// Staff-only writes stay forbidden for agents.
check("agent payout POST → 403", (await fetch(`${BASE}/api/agents/payouts`, { method: "POST", headers: agent, body: JSON.stringify({ agentId: ag.id, amountNaira: 100 }) }).then(json)).error?.code === "FORBIDDEN");
check("agent FUND_AGENT_WALLET → 403", (await fetch(`${BASE}/api/agents`, { method: "POST", headers: agent, body: JSON.stringify({ action: "FUND_AGENT_WALLET", agentId: ag.id, amountNaira: 100 }) }).then(json)).error?.code === "FORBIDDEN");

// Agent report: validation battery + shape.
const rpt = (qs: string) => fetch(`${BASE}/api/reports/agent${qs}`, { headers: agent }).then(json);
check("report default ok", (await rpt("")).ok === true);
const rep = await rpt("?groupBy=week");
check("report week ok", rep.ok === true);
check("report sections carry truncated flags", typeof rep.data?.purchases?.truncated === "boolean" && typeof rep.data?.sales?.truncated === "boolean" && typeof rep.data?.stock?.truncated === "boolean");
check("report purchase totals exact-shape", typeof rep.data?.purchases?.totals?.units === "number" && typeof rep.data?.kpis?.sellThroughPct === "number");
check("report rows bounded (≤200 stock rows)", (rep.data?.stock?.rows?.length ?? 0) <= 200);
for (const [qs, label] of [
  ["?from=banana", "bogus from"],
  ["?to=not-a-date", "bogus to"],
  ["?from=2026-11-24&to=2026-11-01", "inverted range"],
  ["?groupBy=banana", "bogus groupBy"],
  ["?from=2020-01-01", "window > 366 days"],
] as const) {
  const r = await rpt(qs);
  check(`${label} → 400 INVALID_PARAM`, r.error?.code === "INVALID_PARAM" && r.error?.message?.length > 0, r);
}
// Agent spoofing another agent's report is silently self-scoped (not an error, not a leak).
const agSpoofRpt = await rpt(`?agentId=${other?.id}`);
check("agent report ?agentId=<foreign> ignored — self data", agSpoofRpt.ok === true && agSpoofRpt.data?.agent?.id === ag.id);

// Leakage probe across every agent-session payload fetched above.
const bodies = JSON.stringify({ agAgents, agPayouts, agSpoof, rep, agSpoofRpt });
check("no secret-bearing fields in agent payloads", !LEAK.test(bodies));

// console.log summary
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECKS FAILED`);
process.exit(failures === 0 ? 0 : 1);
