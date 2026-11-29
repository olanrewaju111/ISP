// L3 — Webhook / settlement concurrency (Production Readiness Plan Table 9).
// The double-credit risk: duplicate provider deliveries arriving simultaneously.
// Lab execution against the live stack, two parts:
//   (a) 50 concurrent POST /api/payments/confirm for ONE pending payment reference —
//       all racing through settlePayment -> creditWallet at the same moment.
//   (b) 50 concurrent forged webhook deliveries (no verif-hash) — the abuse path.
// Acceptance: duplicates idempotently deduped, zero double credits (exactly one
// FUND-<reference> ledger row, balance credited once), zero 5xx, forged flood all 401.
import { db, TS, check, summary, firstAccount, cleanup, BASE } from "./lib";

const CONC = 50;
const AMOUNT_NAIRA = 2000;
console.log(`L3 settlement concurrency: ${CONC} simultaneous confirms of one reference + ${CONC} concurrent forged webhooks`);

const acct = await firstAccount();

// finance session (same demo credential as the payments suite)
const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "chinedu.okafor@heedfx.ng", password: "demo123" }),
});
const setCookies = loginRes.headers.getSetCookie?.() ?? [];
const cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
if (!cookie || !loginRes.ok) { console.log("finance login failed"); process.exit(1); }

// initiate a real simulated payment (provider registry path, PENDING)
const initRes = await fetch(`${BASE}/api/payments`, {
  method: "POST", headers: { "Content-Type": "application/json", cookie },
  body: JSON.stringify({ accountId: acct.id, amountNaira: AMOUNT_NAIRA, provider: "PAYSTACK", idempotencyKey: `load-l3-${TS}` }),
});
const initJson = await initRes.json();
const reference = initJson?.data?.payment?.reference;
if (!reference) { console.log("initiate failed:", JSON.stringify(initJson)); process.exit(1); }
const payment = await db.payment.findUnique({ where: { reference } });
console.log(`payment ${reference} status=${payment?.status} amount=${payment?.amount} kobo`);

const walletBefore = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;

// ---- (a) 50 concurrent confirms of the same reference
const t0 = performance.now();
const confirms = await Promise.all(Array.from({ length: CONC }, () =>
  fetch(`${BASE}/api/payments/confirm`, {
    method: "POST", headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ reference }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }))
));
const confirmMs = performance.now() - t0;
const statuses = confirms.map((c) => c.status);
const settledFresh = confirms.filter((c) => c.json?.data?.deduplicated === false).length;
const deduped = confirms.filter((c) => c.json?.data?.deduplicated === true).length;
const okCount = statuses.filter((s) => s === 200).length;
const errCount = statuses.filter((s) => s >= 500).length;
console.log(`confirm race done in ${confirmMs.toFixed(0)} ms: ${okCount}×200 (${settledFresh} settled-fresh, ${deduped} deduplicated), ${errCount}×5xx`);

// ---- (b) 50 concurrent forged webhook deliveries
const t1 = performance.now();
const webhooks = await Promise.all(Array.from({ length: CONC }, (_, i) =>
  fetch(`${BASE}/api/payments/flutterwave/webhook`, {
    method: "POST", headers: { "Content-Type": "application/json", "verif-hash": `forged-${i}` },
    body: JSON.stringify({ event: "charge.completed", data: { tx_ref: reference, status: "successful", amount: AMOUNT_NAIRA, currency: "NGN", id: 900000 + i } }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }))
));
const webhookMs = performance.now() - t1;
const whRejected = webhooks.filter((w) => w.status === 401 && w.json?.error?.code === "SIGNATURE_INVALID").length;
const whOther = CONC - whRejected;
console.log(`forged webhook flood done in ${webhookMs.toFixed(0)} ms: ${whRejected}×401 SIGNATURE_INVALID, ${whOther} other`);

// ---- verdicts
const paymentAfter = await db.payment.findUnique({ where: { reference } });
const ledgerRows = await db.walletLedger.findMany({ where: { reference: `FUND-${reference}` } });
const walletAfter = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
const delta = walletAfter - walletBefore;
const notifs = await db.notification.findMany({ where: { dedupeKey: `FUND-${reference}` } });

check("every racing confirm answered 200 (no 5xx under contention)", errCount === 0 && okCount === CONC,
  `${okCount}/${CONC}×200, ${errCount} 5xx — the duplicate loser surfaces an idempotent no-op, not an error (FR-PAY-004)`);
check("exactly one settlement, all others deduplicated", settledFresh === 1 && deduped === CONC - 1,
  `${settledFresh} settled-fresh + ${deduped} deduplicated across ${CONC} concurrent calls in ${confirmMs.toFixed(0)} ms`);
check("zero double credits — exactly one FUND ledger row", ledgerRows.length === 1,
  `${ledgerRows.length} ledger row(s) for reference FUND-${reference}`);
check("wallet credited exactly once", delta === payment!.amount,
  `balance delta ${delta} kobo == payment amount ${payment!.amount} kobo (₦${(delta / 100).toLocaleString()})`);
check("payment status SUCCESSFUL after the race", paymentAfter?.status === "SUCCESSFUL", `status=${paymentAfter?.status}`);
check("exactly one WALLET_FUNDED notification (FR-NTF-006)", notifs.length === 1, `${notifs.length} notification with dedupeKey FUND-${reference}`);
check("forged webhook flood fully rejected", whRejected === CONC, `${whRejected}/${CONC} -> 401 SIGNATURE_INVALID; settlement untouched by the flood`);

// ---- cleanup: revert the funding credit (net-zero wallet drift), remove fixtures
const { debitWallet } = await import("../../../src/lib/wallet");
await debitWallet({
  walletId: acct.wallet.id, amount: payment!.amount, type: "ADJUSTMENT",
  reference: `LOAD-L3-${TS}-REVERT`, note: `load-l3 revert of ${reference}`, actor: null,
});
const walletReverted = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
console.log(`wallet reverted to ${walletReverted} kobo (drift ${walletReverted - walletBefore} kobo, ledger rows kept as audit trail)`);
await cleanup({ subIds: [], paymentIds: [payment!.id], notificationRelatedIds: [payment!.id] });
console.log("payment + notification fixtures removed (ledger + audit rows are append-only by design)");

summary("L3 settlement concurrency");
