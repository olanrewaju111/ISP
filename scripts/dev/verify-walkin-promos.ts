// E2E verification — walk-in promos (captive-portal auto-applied promotions),
// against the LIVE dev server + the real purchase/settle engines:
//   [1] staff API: WALKIN promo create + negative validations (approval gate,
//       PERCENT 100, customerTypes, TIME entitlement, discount w/o channel)
//   [2] public plans board: targeted plan carries promo pricing, other plans
//       do not; banner lists active walk-in promos; NAS-targeted promo appears
//       only with ?nas= matching (strict-NAS contract)
//   [3] portal purchase: auto-apply picks the best eligible promo, the charge
//       is the DISCOUNTED server price; explicit-code path; bogus code 422;
//       expired-window promo 422; NAS-foreign promo 422
//   [4] settle via the SAME engine a verified callback uses → redemption
//       RESERVED→CONFIRMED, bonus PromotionalEntitlement granted, voucher SOLD
//       at the discounted price, allocatedCount incremented
//   [5] caps: per-device cap stops the 3rd redemption on one MAC (PROMO_DEVICE_CAP)
//   [6] release: an unsettled purchase's redemption is RELEASED by the stale
//       payment sweep and the cap frees up (allocatedCount restored)
//   [7] ALLOCATE on a walk-in promo is refused (portal-only channel)
// Usage: bun scripts/dev/verify-walkin-promos.ts
import { PrismaClient } from "../../src/lib/prisma-client";
import { settlePayment } from "../../src/lib/payments/settle";
import { runAllProcessors } from "../../src/lib/processors";

const db = new PrismaClient();
const BASE = "http://127.0.0.1:3000";
const PLAN_CODE = "PRD-WALKIN-PROMO-E2E";
const RETAIL_KOBO = 20000; // ₦200
const PROMO_MAIN = "WALKIN-E2E-25"; // PERCENT 25 + 100MB bonus, targets PLAN_CODE
const PROMO_NAS = "WALKIN-E2E-NAS"; // PERCENT 10, NAS-LKK-01 only
const PROMO_EXPIRED = "WALKIN-E2E-EXP"; // ACTIVE but window already closed
const MAC_A = "AA:BB:CC:11:22:33";
const MAC_B = "AA:BB:CC:11:22:44";
const MAC_C = "AA:BB:CC:11:22:55";
let step = 0;
function banner(t: string) { step += 1; console.log(`\n== [${step}] ${t}`); }
function assert(cond: boolean, label: string) {
  if (!cond) throw new Error(`FAIL: ${label}`);
  console.log(`  ok  ${label}`);
}

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`login failed: ${body?.error?.code} (${res.status})`);
  return /hfx_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}

async function apiStaff(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Cookie: `hfx_session=${token}`, ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function apiPublic(method: string, path: string, body?: unknown, ip = "10.5.60.10") {
  // The limiter keys buckets on x-real-ip (clientIp in src/lib/rate-limit.ts);
  // distinct IPs per call keep the public rate limits out of the test's way.
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-real-ip": ip, "x-forwarded-for": ip },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// ---------------------------------------------------------------- lab fixtures
banner("lab fixtures: product + central voucher stock + promos (idempotent)");
let product = await db.product.findUnique({ where: { code: PLAN_CODE } });
if (!product) {
  product = await db.product.create({
    data: {
      code: PLAN_CODE, name: "Walk-in Promo E2E Plan", category: "FIXED_DATA",
      retailPrice: RETAIL_KOBO, wholesalePrice: 15000, validityDays: 1,
      downloadKbps: 2048, uploadKbps: 1024, dataAllowanceMb: 1024,
      serviceCategories: JSON.stringify(["HOTSPOT"]), allowedLocations: "[]",
      status: "ACTIVE", effectiveFrom: new Date(),
    },
  });
}
console.log(`  product ${PLAN_CODE} retail ₦${RETAIL_KOBO / 100}`);

let batch = await db.voucherBatch.findFirst({ where: { batchCode: "VB-WALKIN-E2E" } });
if (!batch) {
  batch = await db.voucherBatch.create({
    data: { batchCode: "VB-WALKIN-E2E", productId: product.id, quantity: 8, note: "walk-in promo e2e", createdBy: "verify" },
  });
}
const stock = await db.voucher.count({ where: { batchId: batch.id, status: "AVAILABLE" } });
if (stock < 8) {
  const codes = new Set<string>();
  while (codes.size < 8) codes.add(`HFXV-${Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, "0")}-${Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, "0")}-${Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, "0")}`);
  for (const code of codes) {
    await db.voucher.create({
      data: {
        code, batchId: batch.id, productId: product.id, status: "AVAILABLE",
        wholesaleCost: 15000, retailPrice: RETAIL_KOBO,
        expiresAt: new Date(Date.now() + 30 * 864e5),
      },
    }).catch(() => {}); // duplicate code from a prior run — stock is topped up best-effort
  }
}
console.log(`  stock: ${await db.voucher.count({ where: { batchId: batch.id, status: "AVAILABLE" } })} AVAILABLE units`);

async function upsertPromo(code: string, data: {
  name: string; description: string; discountType: string | null; discountValue: number | null;
  entitlementType: string; dataMb: number; planCodes: string[]; nasCodes: string[];
  maxRedemptions: number | null; maxPerDevice: number | null; startsAt: Date; endsAt: Date;
}) {
  const existing = await db.promotion.findUnique({ where: { code } });
  const payload = {
    name: data.name, description: data.description, status: "ACTIVE",
    eligibilityJson: JSON.stringify({ planCodes: data.planCodes, nasCodes: data.nasCodes }),
    entitlementType: data.entitlementType,
    entitlementJson: JSON.stringify({ dataMb: data.dataMb, validityDays: 7 }),
    startsAt: data.startsAt, endsAt: data.endsAt,
    maxRedemptions: data.maxRedemptions, budgetKobo: null, approvalRequired: false,
    channelsJson: JSON.stringify(["WALKIN"]),
    discountType: data.discountType, discountValue: data.discountValue, maxPerDevice: data.maxPerDevice,
    createdBy: "verify",
  };
  if (existing) await db.promotion.update({ where: { id: existing.id }, data: { ...payload, allocatedCount: 0 } });
  else await db.promotion.create({ data: { code, ...payload } });
}
const window0 = { startsAt: new Date(Date.now() - 3600_000), endsAt: new Date(Date.now() + 6 * 3600_000) };
await upsertPromo(PROMO_MAIN, { name: "E2E Walk-in 25%", description: "verify-walkin-promos", discountType: "PERCENT", discountValue: 25, entitlementType: "DATA", dataMb: 100, planCodes: [PLAN_CODE], nasCodes: [], maxRedemptions: 10, maxPerDevice: 2, ...window0 });
await upsertPromo(PROMO_NAS, { name: "E2E NAS-only 10%", description: "verify-walkin-promos", discountType: "PERCENT", discountValue: 10, entitlementType: "NONE", dataMb: 0, planCodes: [PLAN_CODE], nasCodes: ["NAS-LKK-01"], maxRedemptions: 10, maxPerDevice: null, ...window0 });
await upsertPromo(PROMO_EXPIRED, { name: "E2E Expired window", description: "verify-walkin-promos", discountType: "PERCENT", discountValue: 90, entitlementType: "NONE", dataMb: 0, planCodes: [PLAN_CODE], nasCodes: [], maxRedemptions: 10, maxPerDevice: null, startsAt: new Date(Date.now() - 2 * 864e5), endsAt: new Date(Date.now() - 864e5) });
console.log("  promos upserted:", PROMO_MAIN, PROMO_NAS, PROMO_EXPIRED);

// ------------------------------------------------------------------- [1] staff rail
banner("staff API: walk-in create validations");
const staff = await login("adebayo.ogundimu@heedfx.ng", "demo123");

const negApproval = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "WALKIN-NEG-1", name: "x", channels: ["WALKIN"], approvalRequired: true, discountType: "PERCENT", discountValue: 10 }) });
assert(negApproval.status === 400 && /approval/.test(negApproval.body?.error?.message ?? ""), "WALKIN + approvalRequired rejected");

const negPct = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "WALKIN-NEG-2", name: "x", channels: ["WALKIN"], discountType: "PERCENT", discountValue: 100 }) });
assert(negPct.status === 400 && /99/.test(negPct.body?.error?.message ?? ""), "PERCENT 100 rejected (a free plan is COMPLIMENTARY, not a promo)");

const negCust = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "WALKIN-NEG-3", name: "x", channels: ["WALKIN"], eligibility: { customerTypes: ["HOTSPOT"] }, discountType: "PERCENT", discountValue: 10 }) });
assert(negCust.status === 400 && /customerTypes/.test(negCust.body?.error?.message ?? ""), "customerTypes on WALKIN rejected (shared walk-in account)");

const negTime = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "WALKIN-NEG-4", name: "x", channels: ["WALKIN"], entitlementType: "TIME", entitlement: { hours: 1 }, discountType: "PERCENT", discountValue: 10 }) });
assert(negTime.status === 400 && /DATA/.test(negTime.body?.error?.message ?? ""), "TIME entitlement on WALKIN rejected (no provisioned session)");

const noBenefit = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "WALKIN-NEG-5", name: "x", channels: ["WALKIN"], entitlementType: "NONE", entitlement: {} }) });
assert(noBenefit.status === 400 && /benefit/.test(noBenefit.body?.error?.message ?? ""), "WALKIN promo without any benefit rejected");

const negChannel = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "CREATE", code: "STAFF-NEG-1", name: "x", discountType: "PERCENT", discountValue: 10, maxPerDevice: 2 }) });
assert(negChannel.status === 400 && /walk-in-channel/.test(negChannel.body?.error?.message ?? ""), "discount/maxPerDevice without WALKIN channel rejected");

const mainPromoId = (await db.promotion.findUnique({ where: { code: PROMO_MAIN } }))?.id;
assert(!!mainPromoId, "main promo exists for UPDATE");
const upd = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "UPDATE", promotionId: mainPromoId, maxPerDevice: 2, name: "E2E Walk-in 25%" }) });
assert(upd.status === 200, "UPDATE action edits a walk-in promo");

// ------------------------------------------------------------------- [2] board
banner("public plans board: promo pricing + banner + strict NAS");
const board = await apiPublic("GET", "/api/hotspot/plans");
assert(board.status === 200, "board 200");
const plans: { code: string; priceNaira: number; promo?: { code: string; discountLabel: string; originalPriceNaira: number; priceNaira: number } | null }[] = board.json.data.plans;
const promoPlan = plans.find((p) => p.code === PLAN_CODE);
assert(!!promoPlan?.promo, "targeted plan carries promo pricing");
assert(promoPlan!.promo!.code === PROMO_MAIN && promoPlan!.promo!.discountLabel === "25% off", "promo is the 25% walk-in promo");
assert(promoPlan!.promo!.originalPriceNaira === 200 && promoPlan!.promo!.priceNaira === 150, "board price ₦150 vs original ₦200");
const otherPlan = plans.find((p) => p.code !== PLAN_CODE && p.code !== "PRD-SOCIAL-CHAT");
assert(otherPlan && !otherPlan.promo, "other plans show no promo (plan targeting)");
const banners: { code: string; discountLabel: string | null; bonusGb: number | null }[] = board.json.data.promos;
assert(banners.some((b) => b.code === PROMO_MAIN && b.bonusGb === 0.1), "banner lists the promo with bonus GB");
assert(!banners.some((b) => b.code === PROMO_NAS), "NAS-targeted promo hidden without ?nas=");
assert(!banners.some((b) => b.code === PROMO_EXPIRED), "expired-window promo never on the banner");
const boardNas = await apiPublic("GET", "/api/hotspot/plans?nas=NAS-LKK-01");
const bannersNas: { code: string }[] = boardNas.json.data.promos;
assert(bannersNas.some((b) => b.code === PROMO_NAS), "NAS-targeted promo appears with ?nas=NAS-LKK-01");
const boardNasOther = await apiPublic("GET", "/api/hotspot/plans?nas=NAS-OTHER-9");
assert(!(boardNasOther.json.data.promos as { code: string }[]).some((b) => b.code === PROMO_NAS), "NAS-targeted promo hidden for a foreign NAS");

// ------------------------------------------------------------------- [3] purchase rail
banner("portal purchase: auto-apply charges the DISCOUNTED server price");
// ensureWalkinProvision needs the walk-in customer rows — provisioned inside
// initiatePortalPurchase; the lab seed created HFX-C-HOTSPOT.
const autoIp = "10.5.60.21";
const p1 = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_A, ip: "10.5.60.1", nas: "NAS-LKK-01" }, autoIp);
assert(p1.status === 201, `purchase init 201 (got ${p1.status}: ${JSON.stringify(p1.json).slice(0, 200)})`);
assert(p1.json.data.amountNaira === 150, `charged ₦150 (auto-applied 25%), got ₦${p1.json.data.amountNaira}`);
assert(p1.json.data.promo?.code === PROMO_MAIN, "initiation echoes the applied promo");
assert(p1.json.data.promo.originalNaira === 200 && p1.json.data.promo.priceNaira === 150, "initiation echoes original vs discounted price");
const p1Payment = await db.payment.findUnique({ where: { reference: p1.json.data.reference } });
assert(p1Payment?.amount === 15000, "payment row amount is the discounted kobo");
const p1Redemption = await db.promoRedemption.findFirst({ where: { paymentId: p1Payment!.id } });
assert(p1Redemption?.status === "RESERVED" && p1Redemption.discountKobo === 5000, "redemption RESERVED with ₦50 discount");

banner("explicit promo code path");
const p2 = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_B, ip: "10.5.60.2", nas: "NAS-LKK-01", promoCode: PROMO_MAIN }, "10.5.60.22");
assert(p2.status === 201 && p2.json.data.promo?.code === PROMO_MAIN, "explicit code accepted");
assert(p2.json.data.amountNaira === 150, "explicit code charges the same discounted price");

banner("negatives: bogus code / expired window / NAS-foreign promo");
const bad = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_C, ip: "10.5.60.3", nas: "NAS-LKK-01", promoCode: "PROMO-DOES-NOT-EXIST" }, "10.5.60.23");
assert(bad.status === 422 && bad.json.error?.code === "PROMO_INVALID", `bogus code 422 PROMO_INVALID (got ${bad.status} ${bad.json.error?.code})`);
const exp = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_C, ip: "10.5.60.3", nas: "NAS-LKK-01", promoCode: PROMO_EXPIRED }, "10.5.60.24");
assert(exp.status === 422 && exp.json.error?.code === "PROMO_WINDOW", `expired window 422 PROMO_WINDOW (got ${exp.status} ${exp.json.error?.code})`);
const nasForeign = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_C, ip: "10.5.60.3", nas: "NAS-OTHER-9", promoCode: PROMO_NAS }, "10.5.60.25");
assert(nasForeign.status === 422 && nasForeign.json.error?.code === "NAS_NOT_ELIGIBLE", `NAS-foreign 422 NAS_NOT_ELIGIBLE (got ${nasForeign.status} ${nasForeign.json.error?.code})`);
const nasOk = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_C, ip: "10.5.60.3", nas: "NAS-LKK-01", promoCode: PROMO_NAS }, "10.5.60.26");
assert(nasOk.status === 201 && nasOk.json.data.promo?.code === PROMO_NAS, "NAS-targeted promo accepted at its own NAS");
assert(nasOk.json.data.amountNaira === 180, `NAS promo charges ₦180 (10% off ₦200), got ₦${nasOk.json.data.amountNaira}`);

banner("settle purchase 1 → redemption CONFIRMED + bonus entitlement + SOLD at discounted price");
const settle1 = await settlePayment({ reference: p1.json.data.reference, outcome: "SUCCESSFUL", source: "CONSOLE_SIMULATION", correlationId: "walkin-verify-1" });
assert(settle1.status === "SUCCESSFUL", `settle1 SUCCESSFUL (got ${settle1.status})`);
const poll1 = await apiPublic("GET", `/api/hotspot/purchase/status?ref=${p1.json.data.reference}&token=${p1.json.data.token}`, undefined, "10.5.60.27");
assert(poll1.json.data?.status === "SUCCESSFUL" && poll1.json.data?.code, "poll discloses the code to the token holder");
assert(poll1.json.data.amountNaira === 150, "poll amount reflects the discount");
const p1After = await db.promoRedemption.findUnique({ where: { id: p1Redemption!.id } });
assert(p1After?.status === "CONFIRMED", "redemption RESERVED → CONFIRMED");
const bonusEnt = await db.promotionalEntitlement.findFirst({ where: { promotionId: p1After!.promotionId, grantedBy: `WALKIN:${p1After!.id}` } });
assert(!!bonusEnt && bonusEnt.dataMbGranted === 100 && bonusEnt.status === "ACTIVE", "bonus 100MB PromotionalEntitlement granted to the walk-in account");
const soldVoucher = await db.voucher.findUnique({ where: { code: poll1.json.data.code } });
assert(soldVoucher?.status === "SOLD" && soldVoucher.retailPrice === 15000, "voucher SOLD at the discounted retail ₦150");
const promoAfter = await db.promotion.findUnique({ where: { code: PROMO_MAIN } });
assert(promoAfter?.allocatedCount === 2, `allocatedCount counted RESERVED+CONFIRMED intents (got ${promoAfter?.allocatedCount})`);

banner("settle purchase 2 (MAC_B) → confirmed");
const settle2 = await settlePayment({ reference: p2.json.data.reference, outcome: "SUCCESSFUL", source: "CONSOLE_SIMULATION", correlationId: "walkin-verify-2" });
assert(settle2.status === "SUCCESSFUL", "settle2 SUCCESSFUL");

banner("per-device cap: MAC_A reaches maxPerDevice=2, the 3rd is refused with stock + payment cleaned");
// MAC_A holds 1 CONFIRMED redemption (p1); this purchase reaches the cap of 2.
const capFill = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_A, ip: "10.5.60.4", nas: "NAS-LKK-01", promoCode: PROMO_MAIN }, "10.5.60.28");
assert(capFill.status === 201, "MAC_A's 2nd redemption accepted (fills maxPerDevice=2)");
const settleFill = await settlePayment({ reference: capFill.json.data.reference, outcome: "SUCCESSFUL", source: "CONSOLE_SIMULATION", correlationId: "walkin-verify-3" });
assert(settleFill.status === "SUCCESSFUL", "cap-fill purchase settled");
const cap = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_A, ip: "10.5.60.4", nas: "NAS-LKK-01", promoCode: PROMO_MAIN }, "10.5.60.31");
assert(cap.status === 422 && cap.json.error?.code === "PROMO_DEVICE_CAP", `3rd per-device redemption 422 PROMO_DEVICE_CAP (got ${cap.status} ${cap.json.error?.code})`);
const capPayment = await db.payment.findFirst({ where: { reference: cap.json.error?.reference ?? "" } }) ??
  await db.payment.findFirst({ where: { status: "FAILED", purpose: `VOUCHER_PURCHASE:${PLAN_CODE}`, failureReason: { contains: "maximum number of times" } }, orderBy: { createdAt: "desc" } });
assert(!!capPayment && capPayment.status === "FAILED", "cap-failed payment marked FAILED (never payable)");
const stockAfterCap = await db.voucher.count({ where: { batchId: batch.id, status: { in: ["AVAILABLE", "RESERVED"] } } });
assert(stockAfterCap >= 8 - 3, `cap failure released its stock unit (AVAILABLE+RESERVED=${stockAfterCap})`);

banner("release: an unsettled purchase's redemption is RELEASED by the stale-payment sweep");
const macCinit = await apiPublic("POST", "/api/hotspot/purchase", { planCode: PLAN_CODE, mac: MAC_C, ip: "10.5.60.5", nas: "NAS-LKK-01", promoCode: PROMO_MAIN }, "10.5.60.29");
assert(macCinit.status === 201, "release-probe purchase initiated");
const relPayment = await db.payment.findUnique({ where: { reference: macCinit.json.data.reference } });
const relRedemption = await db.promoRedemption.findFirst({ where: { paymentId: relPayment!.id } });
assert(relRedemption?.status === "RESERVED", "release-probe redemption RESERVED");
const countBefore = (await db.promotion.findUnique({ where: { code: PROMO_MAIN } }))!.allocatedCount;
await db.payment.update({ where: { id: relPayment!.id }, data: { initiatedAt: new Date(Date.now() - 40 * 60000) } });
const report = await runAllProcessors();
console.log(`  paymentExpiry: ${report.paymentExpiry.expired} expired`);
const relAfter = await db.promoRedemption.findUnique({ where: { id: relRedemption!.id } });
assert(relAfter?.status === "RELEASED", "sweep RELEASED the unpaid intent");
const countAfter = (await db.promotion.findUnique({ where: { code: PROMO_MAIN } }))!.allocatedCount;
assert(countAfter === countBefore - 1, `allocatedCount restored (${countBefore} → ${countAfter})`);
const relVoucherStatus = await db.voucher.findFirst({ where: { batchId: batch.id, status: "AVAILABLE" }, select: { id: true } });
assert(!!relVoucherStatus, "stock back in circulation for the next buyer");
const expiredPoll = await apiPublic("GET", `/api/hotspot/purchase/status?ref=${macCinit.json.data.reference}&token=${macCinit.json.data.token}`, undefined, "10.5.60.30");
assert(expiredPoll.json.data?.status === "EXPIRED", "buyer's poll degrades to honest EXPIRED");

banner("ALLOCATE on a walk-in promo is refused (portal-only channel)");
const alloc = await apiStaff(staff, "/api/promotions", { method: "POST", body: JSON.stringify({ action: "ALLOCATE", promotionId: promoAfter!.id, accountId: (await db.customer.findUnique({ where: { code: "HFX-C-HOTSPOT" }, include: { account: true } }))!.account!.id }) });
assert(alloc.status === 400 && /walk-in promotion/.test(alloc.body?.error?.message ?? ""), `ALLOCATE refused (got ${alloc.status} ${alloc.body?.error?.code})`);

banner("cleanup: lab fixtures removed (redemptions → entitlements → vouchers → batch → promos → product → payments)");
const promoIds = (await db.promotion.findMany({ where: { code: { in: [PROMO_MAIN, PROMO_NAS, PROMO_EXPIRED] } } })).map((p) => p.id);
const refs = [p1.json.data.reference, p2.json.data.reference, capFill.json.data.reference, nasOk.json.data.reference, macCinit.json.data.reference];
await db.promoRedemption.deleteMany({ where: { OR: [{ promotionId: { in: promoIds } }, { payment: { reference: { in: refs } } }] } });
await db.promotionalEntitlement.deleteMany({ where: { promotionId: { in: promoIds } } });
const testVouchers = await db.voucher.findMany({ where: { batchId: batch.id } });
await db.voucherTransaction.deleteMany({ where: { voucherId: { in: testVouchers.map((v) => v.id) } } });
await db.voucher.deleteMany({ where: { batchId: batch.id } });
await db.voucherBatch.delete({ where: { id: batch.id } }).catch(() => {});
await db.payment.deleteMany({ where: { reference: { in: refs } } });
await db.promotion.deleteMany({ where: { id: { in: promoIds } } });
await db.product.delete({ where: { id: product.id } }).catch(() => {});
console.log("  fixtures deleted");
const left = await db.promoRedemption.count({ where: { promotionId: { in: promoIds } } });
assert(left === 0, "no orphan redemptions");

console.log("\nE2E COMPLETE — walk-in promos verified end to end");
await db.$disconnect();
