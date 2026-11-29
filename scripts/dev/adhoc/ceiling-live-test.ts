const BASE = "http://localhost:3000";
const json = async (r: Response) => { try { return await r.json(); } catch { return { ok: false }; } };
const loginRes = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "adebayo.ogundimu@heedfx.ng", password: "demo123" }) });
const cookie = (loginRes.headers.getSetCookie?.() ?? []).find((c: string) => c.startsWith("hfx_session="))?.split(";")[0];
console.log("staff login:", loginRes.ok, "cookie:", cookie ? "hfx_session=…" : "MISSING");
const auth = { "Content-Type": "application/json", Cookie: cookie ?? "" };
const agents = await fetch(`${BASE}/api/agents`, { headers: auth }).then(json);
const list = agents.data?.agents ?? [];
console.log("agents:", list.map((a: { code: string }) => a.code).join(","));
const ag1 = list.find((a: { code: string }) => a.code === "AG-001");
const ag3 = list.find((a: { code: string }) => a.code === "AG-003");
async function post(body: unknown) {
  const r = await fetch(`${BASE}/api/agents/payouts`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  return { status: r.status, body: await json(r) };
}
const t1 = await post({ agentId: ag1.id, amountNaira: 1, kind: "COMMISSION", note: "probe ceiling test" });
console.log(`AG-001 COMMISSION ₦1 (headroom 0) → ${t1.status}`, t1.body?.error?.code, "|", (t1.body?.error?.message ?? "").slice(0, 100));
const t2 = await post({ agentId: ag3.id, amountNaira: 1, kind: "COMMISSION", note: "probe ceiling test" });
console.log(`AG-003 COMMISSION ₦1 (accrual 0) → ${t2.status}`, t2.body?.error?.code);
const t3 = await post({ agentId: ag3.id, amountNaira: 5000, kind: "WHOLESALE_SETTLEMENT", note: "probe sanity" });
console.log(`AG-003 WHOLESALE_SETTLEMENT ₦5,000 → ${t3.status}`, t3.body?.data?.reference ?? t3.body?.error?.code);
if (t3.status === 201 && t3.body?.data?.id) {
  const c = await fetch(`${BASE}/api/agents/payouts`, { method: "PATCH", headers: auth, body: JSON.stringify({ payoutId: t3.body.data.id, action: "CANCEL", note: "probe cleanup" }) });
  console.log(`cancel → ${c.status}`, (await json(c))?.data?.status);
}
const after1 = await fetch(`${BASE}/api/agents/payouts?agentId=${ag1.id}`, { headers: auth }).then(json);
console.log("AG-001 RECORDED residue:", (after1.data?.payouts ?? []).filter((p: { status: string }) => p.status === "RECORDED").length);
const after3 = await fetch(`${BASE}/api/agents/payouts?agentId=${ag3.id}`, { headers: auth }).then(json);
console.log("AG-003 RECORDED residue:", (after3.data?.payouts ?? []).filter((p: { status: string }) => p.status === "RECORDED").length);
