// Live E2E for the captive portal ONLINE PURCHASE rail (Runbook §22 evidence,
// §43 extended). Drives the public API exactly as the portal page does, settles
// the payment through the SAME settlePayment engine a verified provider callback
// uses, proves code disclosure requires the purchase token, pins the sweep-3
// money contract (a portal sale is a SALE — no wallet credit, no FUND ledger
// row), and probes the initiation-time stock reservation lifecycle (initiate →
// RESERVED+pin → expiry sweep → back to AVAILABLE, buyer sees EXPIRED).
// Usage:
//   bun scripts/dev/verify-portal-purchase.ts [mac]
import { PrismaClient } from "../../src/lib/prisma-client";
import { settlePayment } from "../../src/lib/payments/settle";
import { runAllProcessors } from "../../src/lib/processors";
import { RESERVATION_RELEASED_TX_TYPE, RESERVATION_TX_TYPE, refGuard } from "../../src/lib/hotspot-purchase";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
const MAC = (process.argv[2] ?? "AA:BB:CC:DD:EE:88").toUpperCase();
const XFF = "10.5.50.88";

function banner(t: string) { console.log(`\n== ${t}`); }

async function api(method: string, path: string, body?: unknown, ip = XFF) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const macNorm = MAC.replace(/[:.\-\s]/g, "").toUpperCase().match(/.{2}/g)!.join(":");

banner("1. purchase init (server price, labelled simulation in the lab)");
const init = await api("POST", "/api/hotspot/purchase", {
  planCode: "PRD-DAY-PASS", mac: MAC, ip: "10.5.50.88", nas: "NAS-LKK-01",
});
console.log("HTTP", init.status, { ok: init.status === 201, provider: init.json.data?.provider, providerMode: init.json.data?.providerMode, checkoutUrlPresent: Boolean(init.json.data?.checkoutUrl), referencePresent: Boolean(init.json.data?.reference), tokenPresent: Boolean(init.json.data?.token) });
if (init.status !== 201) { console.log("FAILED at init"); process.exit(1); }
const d = init.json.data;
console.log(`provider=${d.provider} mode=${d.providerMode} checkoutUrlPresent=${Boolean(d.checkoutUrl)} referencePresent=${Boolean(d.reference)} tokenPresent=${Boolean(d.token)}`);

banner("2. poll before settlement");
const poll0 = await api("GET", `/api/hotspot/purchase/status?ref=${d.reference}&token=${d.token}`);
console.log("HTTP", poll0.status, { status: poll0.json.data?.status ?? "unavailable" });

banner("3. disclosure gate: wrong token and unknown ref both 404");
const badTok = await api("GET", `/api/hotspot/purchase/status?ref=${d.reference}&token=${"0".repeat(32)}`);
const badRef = await api("GET", `/api/hotspot/purchase/status?ref=PAY-999999&token=${d.token}`);
console.log("wrong token ->", badTok.status, badTok.json.error?.code);
console.log("unknown ref ->", badRef.status, badRef.json.error?.code);
if (badTok.status !== 404 || badRef.status !== 404) { console.log("FAILED: disclosure gate"); process.exit(1); }

banner("4. settle through the engine a verified callback uses (portal SALE: activation hook, NO wallet credit — sweep round 3 money contract)");
const settled = await settlePayment({
  reference: d.reference,
  outcome: "SUCCESSFUL",
  source: "CONSOLE_SIMULATION",
  correlationId: "hsp-verify-0001",
});
console.log("settlement completed:", Boolean(settled));

banner("5. poll after settlement -> SUCCESSFUL + code");
const poll1 = await api("GET", `/api/hotspot/purchase/status?ref=${d.reference}&token=${d.token}`);
console.log("HTTP", poll1.status, { status: poll1.json.data?.status ?? "unavailable", codePresent: Boolean(poll1.json.data?.code) });
if (poll1.json.data?.status !== "SUCCESSFUL" || !poll1.json.data?.code) { console.log("FAILED: no code after settlement"); process.exit(1); }
const code = poll1.json.data.code;

banner("5b. sweep-3 money contract (BEFORE redeem): SALE, not funding");
const payEarly = await db.payment.findUnique({ where: { reference: d.reference } });
console.log("payment:", payEarly?.status, payEarly?.purpose, (payEarly?.amount ?? 0) / 100, "NGN");
if (payEarly?.status !== "SUCCESSFUL" || !payEarly?.purpose.startsWith("VOUCHER_PURCHASE:")) { console.log("FAILED: payment not a settled portal sale"); process.exit(1); }
// A portal purchase is a RETAIL SALE of a voucher, not wallet funding —
// settling it must NOT credit the shared walk-in wallet and must NOT write a
// FUND-<ref> ledger row (double-booking value on a login-less account). The
// revenue evidence is the SOLD voucher at the paid retail price.
const ledEarly = await db.walletLedger.findFirst({ where: { reference: `FUND-${d.reference}` } });
console.log("FUND ledger row:", ledEarly ? `UNEXPECTED ${ledEarly.type}` : "absent (correct for a sale)");
if (ledEarly) { console.log("FAILED: portal sale wrote a wallet-credit ledger row"); process.exit(1); }
const vEarly = await db.voucher.findUnique({ where: { code }, select: { status: true, retailPrice: true, soldToAccount: true } });
console.log("voucher:", vEarly?.status, "retail", (vEarly?.retailPrice ?? 0) / 100, "soldToAccount set:", !!vEarly?.soldToAccount);
if (vEarly?.status !== "SOLD" || vEarly.retailPrice !== payEarly.amount || !vEarly.soldToAccount) { console.log("FAILED: voucher not SOLD at the paid price"); process.exit(1); }

banner("6. re-poll is idempotent (same code, no second sale)");
const poll2 = await api("GET", `/api/hotspot/purchase/status?ref=${d.reference}&token=${d.token}`);
console.log("same code returned:", poll2.json.data?.code === code);

banner("7. connect through the ordinary redeem rail (walk-in provisioning + hand-back)");
const conn = await api("POST", "/api/hotspot/connect", { code, mac: MAC, ip: "10.5.50.88", nas: "NAS-LKK-01", dst: "https://example.com/after-purchase" });
console.log("HTTP", conn.status, { outcome: conn.json.data?.outcome ?? "unavailable" });
if (conn.json.data?.outcome !== "REDEEM") { console.log("FAILED: connect"); process.exit(1); }

banner("8. DB state after redeem: lifecycle continuation + audit trail");
const pay = await db.payment.findUnique({ where: { reference: d.reference } });
console.log("payment:", pay?.status, pay?.purpose, (pay?.amount ?? 0) / 100, "NGN");
if (pay?.status !== "SUCCESSFUL" || !pay?.purpose.startsWith("VOUCHER_PURCHASE:")) { console.log("FAILED: payment not a settled portal sale"); process.exit(1); }
const v = await db.voucher.findUnique({ where: { code } });
console.log("voucher after connect:", v?.status);
if (v?.status !== "REDEEMED") { console.log("FAILED: connected voucher not REDEEMED"); process.exit(1); }
const vt = await db.voucherTransaction.findFirst({ where: { voucherId: v?.id ?? "", type: "SOLD_TO_CUSTOMER" }, orderBy: { createdAt: "desc" } });
console.log("sale marker transaction present:", Boolean(vt));
const audits = await db.auditLog.findMany({
  where: { action: { in: ["PORTAL_PURCHASE_INITIATED", "PORTAL_VOUCHER_ACTIVATED", "PAYMENT_SETTLED", "HOTSPOT_CONNECT"] } },
  orderBy: { createdAt: "desc" }, take: 4,
});
console.log("audits:", audits.map((a) => a.action).join(" -> "));

banner("9. negatives: unknown plan");
const badPlan = await api("POST", "/api/hotspot/purchase", { planCode: "PRD-DOES-NOT-EXIST", mac: MAC }, "10.5.50.201");
console.log("HTTP", badPlan.status, badPlan.json.error?.code, "-", String(badPlan.json.error?.message ?? "").slice(0, 80));

// ---------------------------------------------------------------- §43: reservation lifecycle
// Initiation pins ONE central unit (AVAILABLE → RESERVED) BEFORE money can
// move, so a buyer can never race another visitor for the last unit. The
// counterpart: an abandoned purchase must NOT strand that unit forever —
// FR-PAY-005 expiry sweep (payment_expiry_minutes, default 30) must expire the
// payment AND return the pinned unit to sellable stock, with the buyer's poll
// degrading to an honest EXPIRED. Fresh IP for a clean rate-limit bucket.
banner("10. initiate a purchase and leave it unsettled (fresh IP, own bucket)");
const MAC2 = (MAC.slice(0, -1) + (MAC.endsWith("9") ? "A" : "9")).toUpperCase();
const init2 = await api("POST", "/api/hotspot/purchase", { planCode: "PRD-DAY-PASS", mac: MAC2, ip: "10.5.50.88", nas: "NAS-LKK-01" }, "10.5.50.202");
if (init2.status !== 201) { console.log("FAILED at init2", init2.status, init2.json.error?.code ?? "UNKNOWN"); process.exit(1); }
const d2 = init2.json.data;
console.log("second purchase initialized:", Boolean(d2.reference && d2.token));
const pinned = await db.voucherTransaction.findFirst({
  where: { type: RESERVATION_TX_TYPE, note: { contains: refGuard(d2.reference) } },
  select: { voucherId: true },
});
if (!pinned) { console.log("FAILED: initiation did not pin a reservation"); process.exit(1); }
const reservedBefore = await db.voucher.findUnique({ where: { id: pinned.voucherId }, select: { status: true, code: true } });
console.log("pinned unit status:", reservedBefore?.status);
if (reservedBefore?.status !== "RESERVED") { console.log("FAILED: pinned unit not RESERVED"); process.exit(1); }

banner("11. age the payment past the FR-PAY-005 window and run the processor cycle");
await db.payment.update({ where: { reference: d2.reference }, data: { initiatedAt: new Date(Date.now() - 40 * 60000) } });
const report = await runAllProcessors();
console.log("paymentExpiry:", report.paymentExpiry.expired, "expired");
const pay2 = await db.payment.findUnique({ where: { reference: d2.reference } });
console.log("payment2:", pay2?.status, "-", pay2?.failureReason);
if (pay2?.status !== "EXPIRED" || pay2.failureReason !== "Payment window elapsed") { console.log("FAILED: stale payment not expired"); process.exit(1); }
const unitAfter = await db.voucher.findUnique({ where: { id: pinned.voucherId }, select: { status: true } });
console.log("pinned unit after sweep:", unitAfter?.status);
if (unitAfter?.status !== "AVAILABLE") { console.log("FAILED: reservation not released to stock"); process.exit(1); }
const released = await db.voucherTransaction.findFirst({
  where: { voucherId: pinned.voucherId, type: RESERVATION_RELEASED_TX_TYPE },
  orderBy: { createdAt: "desc" },
  select: { note: true },
});
console.log("reservation release marker present:", Boolean(released));
if (!released) { console.log("FAILED: no RESERVATION_RELEASED marker"); process.exit(1); }

banner("12. buyer's token-gated poll after expiry → honest EXPIRED, buyer-safe copy");
const pollExpired = await api("GET", `/api/hotspot/purchase/status?ref=${d2.reference}&token=${d2.token}`);
console.log("HTTP", pollExpired.status, { status: pollExpired.json.data?.status, failureReason: pollExpired.json.data?.failureReason });
if (pollExpired.json.data?.status !== "EXPIRED" || pollExpired.json.data?.failureReason !== "Payment window elapsed") {
  console.log("FAILED: poll after expiry not buyer-safe EXPIRED"); process.exit(1);
}
const pollExpiredBad = await api("GET", `/api/hotspot/purchase/status?ref=${d2.reference}&token=${"f".repeat(32)}`);
if (pollExpiredBad.status !== 404) { console.log("FAILED: wrong token must still 404 after expiry"); process.exit(1); }
console.log("wrong token after expiry ->", pollExpiredBad.status);

console.log("\nE2E COMPLETE");
