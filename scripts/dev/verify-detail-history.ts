// Live endpoint probe — portal ticket detail + payment history (RUNBOOK §29).
// Verifies: (1) payments shape carries every UI-UX §6.13 field + truncated flag,
// (2) support list carries the truncation flag and a lastMessage that is REALLY
// the latest message, (3) whitespace-only create/reply is rejected, (4) create →
// detail → reply → staff-message round trip (internal notes never leak), (5)
// cross-account reads/replies are 404, (6) the reply rate limit actually fires
// (21st POST in the window → 429 RATE_LIMITED).
// Demo customer keeps its budget clean for the browser walkthrough; the flood
// test runs on a dedicated probe identity.
import { PrismaClient } from "../../src/lib/prisma-client";
const BASE = "http://localhost:3000";
const db = new PrismaClient();

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`, cond ? "" : JSON.stringify(extra));
  if (!cond) failures++;
}
const json = async (res: Response) => { try { return await res.json(); } catch { return { ok: false, error: { code: "UNPARSEABLE" } }; } };

// ---------------------------------------------------------------- demo customer
const login = await fetch(`${BASE}/api/mobile/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "demo.customer@heedfx.test", password: "demo-pass-2026" }),
}).then(json);
check("demo login ok", login.ok === true);
const demoAuth = { "Content-Type": "application/json", Authorization: `Bearer ${login.data.token}` };

// 1. Payments shape — §6.13 fields + cap flag + no provider internals leaked.
const pay = await fetch(`${BASE}/api/mobile/payments`, { headers: demoAuth }).then(json);
check("payments ok", pay.ok === true);
check("payments carries truncated boolean", typeof pay.data?.truncated === "boolean", pay.data?.truncated);
check("payments ≤ 50 rows", Array.isArray(pay.data?.payments) && pay.data.payments.length <= 50, pay.data?.payments?.length);
const payRows = pay.data?.payments ?? [];
check("payment rows have every §6.13 field",
  payRows.every((p: Record<string, unknown>) =>
    ["reference", "amountNaira", "provider", "status", "purpose", "failureReason", "initiatedAt", "confirmedAt"]
      .every((k) => k in p)), payRows[0]);
check("payment amounts are finite ≥ 0 naira",
  payRows.every((p: { amountNaira: number }) => Number.isFinite(p.amountNaira) && p.amountNaira >= 0));
check("payment statuses from SRS 6.3 set",
  payRows.every((p: { status: string }) => ["INITIATED", "PENDING", "SUCCESSFUL", "FAILED", "EXPIRED", "REVERSED", "REFUNDED"].includes(p.status)));
check("payments ordered newest first",
  payRows.every((p: { initiatedAt: string }, i: number) => i === 0 || payRows[i - 1].initiatedAt >= p.initiatedAt));
check("no provider internals in payment rows",
  payRows.every((p: Record<string, unknown>) => !("providerRef" in p) && !("checkoutUrl" in p) && !("idempotencyKey" in p)));

// 2. Support list shape + the lastMessage desc fix.
const list = await fetch(`${BASE}/api/mobile/support`, { headers: demoAuth }).then(json);
check("support list ok", list.ok === true);
check("support list carries truncated boolean", typeof list.data?.truncated === "boolean");
check("ticket rows have category/resolvedAt/lastMessage",
  (list.data?.tickets ?? []).every((t: Record<string, unknown>) =>
    ["id", "reference", "subject", "category", "status", "priority", "createdAt", "resolvedAt", "lastMessage"].every((k) => k in t)));

// 3. Demo ticket fixture (idempotent): opening message + STAFF reply + STAFF internal note.
const demo = await db.customerPortalUser.findUniqueOrThrow({
  where: { email: "demo.customer@heedfx.test" }, select: { customerAccountId: true },
});
let fixture = await db.supportTicket.findFirst({
  where: { customerAccountId: demo.customerAccountId, subject: "Portal detail verification" },
  include: { messages: true },
});
if (!fixture) {
  const recent = await db.supportTicket.findMany({ orderBy: { reference: "desc" }, take: 12, select: { reference: true } });
  let lastSeq = 0;
  for (const r of recent) { const n = parseInt(r.reference.slice(4), 10); if (!Number.isNaN(n) && n > lastSeq) lastSeq = n; }
  const created = await db.supportTicket.create({
    data: {
      reference: `TKT-${String(lastSeq + 1).padStart(4, "0")}`,
      customerAccountId: demo.customerAccountId,
      subject: "Portal detail verification",
      category: "CONNECTIVITY",
      status: "IN_PROGRESS",
    },
  });
  await db.ticketMessage.create({ data: { ticketId: created.id, authorType: "CUSTOMER", authorName: "Demo Customer", body: "Fibre dropped since yesterday evening — portal detail probe fixture." } });
  await db.ticketMessage.create({ data: { ticketId: created.id, authorType: "STAFF", authorName: "Ngozi Balogun", body: "Thanks — we have scheduled a field engineer for tomorrow morning." } });
  await db.ticketMessage.create({ data: { ticketId: created.id, authorType: "STAFF", authorName: "Ngozi Balogun", body: "INTERNAL-NOTE-Sentinel-Do-Not-Show: customer disputes last invoice.", internal: true } });
  fixture = await db.supportTicket.findFirst({ where: { id: created.id }, include: { messages: true } });
}
check("demo fixture ticket ready", !!fixture);
const internalNote = fixture!.messages.find((m) => m.internal);

// 4. Ticket detail: internal notes NEVER cross the wire; messages ascend.
const det = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, { headers: demoAuth }).then(json);
check("detail ok", det.ok === true);
check("detail carries ticket header fields",
  det.data?.ticket && ["id", "reference", "subject", "category", "status", "priority", "createdAt", "resolvedAt"].every((k) => k in det.data.ticket));
check("internal note NOT in detail messages",
  !det.data.messages.some((m: { body: string }) => m.body.includes("INTERNAL-NOTE-Sentinel")), internalNote?.body);
check("staff reply visible in detail",
  det.data.messages.some((m: { authorType: string; body: string }) => m.authorType === "STAFF" && m.body.includes("field engineer")));
check("detail messages ascending",
  det.data.messages.every((m: { createdAt: string }, i: number) => i === 0 || det.data.messages[i - 1].createdAt <= m.createdAt));

// 5. Whitespace-only reply rejected (trim before the falsy check).
const ws = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, {
  method: "POST", headers: demoAuth, body: JSON.stringify({ body: "   " }),
}).then(json);
check("whitespace-only reply → 400 VALIDATION", ws.ok === false && ws.error?.code === "VALIDATION", ws);

// 6. Real reply lands and becomes the list's lastMessage (desc fix proof).
const reply = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, {
  method: "POST", headers: demoAuth, body: JSON.stringify({ body: "Portal reply — thread detail verified." }),
}).then(json);
check("reply → 201", reply.ok === true, reply);
const det2 = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, { headers: demoAuth }).then(json);
check("reply appears last in thread",
  det2.data.messages[det2.data.messages.length - 1]?.body === "Portal reply — thread detail verified.");
const list2 = await fetch(`${BASE}/api/mobile/support`, { headers: demoAuth }).then(json);
const fixtureRow = list2.data.tickets.find((t: { id: string }) => t.id === fixture!.id);
check("list lastMessage is the LATEST message (desc fix)", fixtureRow?.lastMessage === "Portal reply — thread detail verified.", fixtureRow?.lastMessage);

// ---------------------------------------------------------------- probe identity
// Dedicated account for the flood + cross-account tests so the demo customer's
// rate buckets stay clean for the browser walkthrough.
const probeEmail = `probe.detail.${Date.now()}@heedfx.test`;
const reg = await fetch(`${BASE}/api/mobile/auth/register`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "Detail Probe", email: probeEmail, password: "probe-pass-2026" }),
}).then(json);
check("probe register ok", reg.ok === true, reg);
const plogin = await fetch(`${BASE}/api/mobile/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: probeEmail, password: "probe-pass-2026" }),
}).then(json);
check("probe login ok", plogin.ok === true);
const pAuth = { "Content-Type": "application/json", Authorization: `Bearer ${plogin.data.token}` };

// 7. Fresh account: empty payments + tickets with truncated=false.
const pPay = await fetch(`${BASE}/api/mobile/payments`, { headers: pAuth }).then(json);
check("probe payments empty, truncated=false", pPay.ok && pPay.data.payments.length === 0 && pPay.data.truncated === false, pPay.data);
const pList = await fetch(`${BASE}/api/mobile/support`, { headers: pAuth }).then(json);
check("probe tickets empty, truncated=false", pList.ok && pList.data.tickets.length === 0 && pList.data.truncated === false, pList.data);

// 8. Cross-account: probe cannot read or reply to the demo ticket.
//    The reply attempt is a real POST — it 404s on ownership AND consumes the
//    first hit of the probe's reply bucket (the limiter runs BEFORE the
//    ownership check), which the flood arithmetic below depends on.
const xRead = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, { headers: pAuth }).then(json);
check("cross-account read → 404", xRead.ok === false && xRead.error?.code === "NOT_FOUND", xRead);
const xReply = await fetch(`${BASE}/api/mobile/support/${fixture!.id}`, {
  method: "POST", headers: pAuth, body: JSON.stringify({ body: "cross-account reply attempt" }),
}).then(json);
check("cross-account reply → 404", xReply.ok === false && xReply.error?.code === "NOT_FOUND", xReply);

// 9. Probe's own ticket: whitespace subject rejected, real create 201 with the
//    expected next reference (max numeric suffix + 1 — count()+1 collision class).
const wsCreate = await fetch(`${BASE}/api/mobile/support`, {
  method: "POST", headers: pAuth, body: JSON.stringify({ subject: " ", description: "body" }),
}).then(json);
check("whitespace-only subject → 400 VALIDATION", wsCreate.ok === false && wsCreate.error?.code === "VALIDATION", wsCreate);
const recentRefs = await db.supportTicket.findMany({ orderBy: { reference: "desc" }, take: 12, select: { reference: true } });
let maxSeq = 0;
for (const r of recentRefs) { const n = parseInt(r.reference.slice(4), 10); if (!Number.isNaN(n) && n > maxSeq) maxSeq = n; }
const create = await fetch(`${BASE}/api/mobile/support`, {
  method: "POST", headers: pAuth, body: JSON.stringify({ subject: "Probe ticket", category: "BILLING", description: "Rate-limit flood fixture." }),
}).then(json);
check("probe create → 201", create.ok === true, create);
check("reference is the expected next suffix",
  create.data?.ticket?.reference === `TKT-${String(maxSeq + 1).padStart(4, "0")}`,
  { got: create.data?.ticket?.reference, expected: `TKT-${String(maxSeq + 1).padStart(4, "0")}` });
const probeTicketId = create.data.ticket.id;

// 10. Reply flood: hit 1 was the cross-account reply attempt (404, counted).
//     19 more → 201 (window total 20), the 21st → 429.
let created201 = 0, lastResp: any = null;
for (let i = 0; i < 19; i++) {
  lastResp = await fetch(`${BASE}/api/mobile/support/${probeTicketId}`, {
    method: "POST", headers: pAuth, body: JSON.stringify({ body: `Flood reply ${i + 1}` }),
  }).then(json);
  if (lastResp.ok) created201++;
}
check("19 flood replies accepted (window total 20)", created201 === 19, { created201, last: lastResp });
const flood21 = await fetch(`${BASE}/api/mobile/support/${probeTicketId}`, {
  method: "POST", headers: pAuth, body: JSON.stringify({ body: "Flood reply 21" }),
}).then(json);
check("21st reply in window → 429 RATE_LIMITED", flood21.ok === false && flood21.error?.code === "RATE_LIMITED", flood21);
const pDet = await fetch(`${BASE}/api/mobile/support/${probeTicketId}`, { headers: pAuth }).then(json);
check("GET still works while reply bucket is exhausted (reads not throttled)",
  pDet.ok === true && pDet.data.messages.length === 20, pDet.data?.messages?.length);

// ═════════════════════════════════════════ §34 round 3: receipt surface probes
// 11. Mobile payment receipt: ledgerTruncated honesty flag, this-payment-only
//     ledger rows (boundary-safe), and NO token-bearing fields.
const { isRefRowFor } = await import("@/lib/payments/refund-math");
const demoAccount = await db.customerPortalUser.findUniqueOrThrow({
  where: { email: "demo.customer@heedfx.test" }, select: { customerAccountId: true },
});
const demoPayment = await db.payment.findFirst({
  where: { customerAccountId: demoAccount.customerAccountId }, orderBy: { initiatedAt: "desc" },
  select: { id: true, reference: true },
});
check("demo customer has a payment to probe", !!demoPayment, demoPayment);
if (demoPayment) {
  const receipt = await fetch(`${BASE}/api/mobile/payments/${demoPayment.id}`, { headers: demoAuth }).then(json);
  check("mobile receipt ok", receipt.ok === true, receipt.error);
  check("mobile receipt carries ledgerTruncated boolean", typeof receipt.data?.ledgerTruncated === "boolean", receipt.data?.ledgerTruncated);
  check("mobile receipt carries linkedToWallet boolean", typeof receipt.data?.payment?.linkedToWallet === "boolean", receipt.data?.payment?.linkedToWallet);
  check("mobile receipt: every ledger row belongs to THIS payment (boundary-safe)",
    (receipt.data?.ledger ?? []).every((l: { reference: string }) =>
      l.reference === `FUND-${demoPayment.reference}` || isRefRowFor(demoPayment.reference, l.reference)),
    receipt.data?.ledger?.map((l: { reference: string }) => l.reference));
  check("mobile receipt leaks no token-bearing fields",
    !JSON.stringify(receipt.data).includes("checkoutUrl") && !JSON.stringify(receipt.data).includes("idempotencyKey"));
  const xPay = await fetch(`${BASE}/api/mobile/payments/${demoPayment.id}`, { headers: pAuth }).then(json);
  check("cross-account payment receipt → 404 (no id enumeration)", xPay.ok === false && xPay.error?.code === "NOT_FOUND", xPay);
}

// 12. Staff receipt route (/api/payments/[id]): params-first guard, authz,
//     PII discipline, boundary-safe ledger attribution.
const cookieOf = (res: Response) => (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith("hfx_session="))?.split(";")[0] ?? "";
const staffLogin = await fetch(`${BASE}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "adebayo.ogundimu@heedfx.ng", password: "demo123" }),
});
check("staff login ok", staffLogin.status === 200, staffLogin.status);
const staffAuth = { "Content-Type": "application/json", Cookie: cookieOf(staffLogin) };
const agentLogin = await fetch(`${BASE}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "agent.freedomnet@heedfx.ng", password: "demo123" }),
});
check("agent login ok", agentLogin.status === 200, agentLogin.status);
const agentAuth = { "Content-Type": "application/json", Cookie: cookieOf(agentLogin) };

const noAuth = await fetch(`${BASE}/api/payments/${demoPayment?.id ?? "PAY-000001"}`).then(json);
check("staff receipt without session → 401", noAuth.ok === false && noAuth.error?.code === "UNAUTHENTICATED", noAuth);
// Params BEFORE authz: an oversized and a control-character id get 400
// INVALID_PARAM even with NO session — the guard never reaches permission land.
const oversized = await fetch(`${BASE}/api/payments/${"x".repeat(200)}`).then(json);
check("staff receipt: oversized id → 400 INVALID_PARAM before authz", oversized.ok === false && oversized.error?.code === "INVALID_PARAM", oversized);
const ctrl = await fetch(`${BASE}/api/payments/${encodeURIComponent("abc\nPAY-000001")}`).then(json);
check("staff receipt: control-char id → 400 INVALID_PARAM before authz", ctrl.ok === false && ctrl.error?.code === "INVALID_PARAM", ctrl);
const unknown404 = await fetch(`${BASE}/api/payments/cjunknownpaymentid0000000000`, { headers: staffAuth }).then(json);
check("staff receipt: well-formed unknown id → 404", unknown404.ok === false && unknown404.error?.code === "NOT_FOUND", unknown404);
if (demoPayment) {
  const staffReceipt = await fetch(`${BASE}/api/payments/${demoPayment.id}`, { headers: staffAuth }).then(json);
  check("staff receipt ok", staffReceipt.ok === true, staffReceipt.error);
  check("staff receipt shape: identity fields only (name/code/accountNumber)",
    staffReceipt.data?.payment && ["customer", "customerCode", "accountNumber", "linkedToWallet"].every((k) => k in staffReceipt.data.payment)
    && typeof staffReceipt.data?.ledgerTruncated === "boolean"
    && !("email" in staffReceipt.data.payment) && !("phone" in staffReceipt.data.payment),
    staffReceipt.data?.payment);
  check("staff receipt leaks no checkoutUrl/idempotencyKey",
    !JSON.stringify(staffReceipt.data).includes("checkoutUrl") && !JSON.stringify(staffReceipt.data).includes("idempotencyKey"));
  check("staff receipt: ledger rows boundary-safe for THIS payment",
    (staffReceipt.data?.ledger ?? []).every((l: { reference: string }) =>
      l.reference === `FUND-${demoPayment.reference}` || isRefRowFor(demoPayment.reference, l.reference)),
    staffReceipt.data?.ledger?.map((l: { reference: string }) => l.reference));
  const agentReceipt = await fetch(`${BASE}/api/payments/${demoPayment.id}`, { headers: agentAuth }).then(json);
  check("staff receipt as AGENT role → 403 FORBIDDEN", agentReceipt.ok === false && agentReceipt.error?.code === "FORBIDDEN", agentReceipt);
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
await db.$disconnect();
process.exit(failures === 0 ? 0 : 1);
