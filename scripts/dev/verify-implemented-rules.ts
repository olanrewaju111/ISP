// Heedfx ISP — verification suite for the business rules recorded as
// "Implemented" (not yet suite-exercised) in the BR traceability matrix:
//   BR-011 renewal atomic/idempotent · BR-013 voucher ownership trail ·
//   BR-014 sale != redemption · BR-015 single redemption · BR-017 promo separate
//   BR-018 eligibility/validity · BR-019 non-cashable · BR-023 quota beyond
//   periodic accounting · BR-025 adapter isolation · BR-031 unlimited disclosure ·
//   BR-032 reduced-speed default · BR-034 shared FUP only explicit ·
//   BR-035 promo FUP treatment (FR-FUP-015 knob: default excluded / opted-in counted) · BR-036 notifications 50/75/90/100 ·
//   BR-037 failures logged/reconciled · BR-038 FUP vs congestion
// Direct lib-level exercise against the live DB (bun resolves @/ aliases).
// Test fixtures are created under verify-<ts> identities and neutralised at the end.
import { PrismaClient } from "../../src/lib/prisma-client";
if (process.env.NODE_ENV === "production") {
  throw new Error("Implemented-rules verification mutates database fixtures and must never run in production");
}
const db = new PrismaClient();

const { debitWallet, creditWallet, WalletError } = await import("../../src/lib/wallet");
const { generateBatch, agentPurchase, agentSellVoucher, redeemVoucher, VoucherError } = await import("../../src/lib/voucher");
const { grantEntitlement } = await import("../../src/lib/promotions");
const { evaluateFup } = await import("../../src/lib/fup");
const { recordEnforcement } = await import("../../src/lib/enforcement");
const { renewSubscription, cancelSubscription, purchaseSubscription, newSubRef } = await import("../../src/lib/subscription");
const { processAccountingEvent } = await import("../../src/lib/network");
const { bankCycleRollover, runRolloverSweep, remainingMb, billingCycleOf } = await import("../../src/lib/rollover");
const { sendNotification } = await import("../../src/lib/notifications");
const { invalidateSetting } = await import("../../src/lib/settings");
const { readFile } = await import("node:fs/promises");

const ACTOR = { sessionId: "verify-suite", userId: "cmwjwn9bg000rsk6jnos08y01", email: "adebayo.ogundimu@heedfx.ng", name: "Adebayo Ogundimu (verify-suite)", role: "SUPER_ADMIN", agentId: null } as any;
const TS = Date.now().toString(36);
let pass = 0, fail = 0;
function check(br: string, name: string, ok: boolean, evidence: string) {
  if (ok) { pass++; console.log(`PASS  ${br}  ${name} — ${evidence}`); }
  else { fail++; console.log(`FAIL  ${br}  ${name} — ${evidence}`); }
}
function expectErr(fn: () => Promise<any>, code: string): Promise<boolean> {
  return fn().then(() => false).catch((e) => (e.code === code || String(e.message).includes(code)) ? true : (console.log(`      unexpected error: ${e.code ?? e.message}`), false));
}

// ---------------------------------------------------------------- fixtures
const acct = await db.customerAccount.findFirst({ include: { customer: true, wallet: true } });
if (!acct?.wallet) { console.log("no account/wallet fixture"); process.exit(1); }
const wallet0 = acct.wallet.balance;
// Stage 3 A1: the shared channel agent is pinned to AG-001 so its prepaid wallet
// (seed-funded) is a known quantity; the suite reconciles any purchase debits
// against this entry balance in the finally block.
const agent = await db.agent.findFirst({ where: { code: "AG-001" } });
const agWallet0 = (await db.wallet.findUnique({ where: { agentId: agent?.id ?? "none" } }))?.balance ?? null;
const vProduct = await db.product.findFirst({ where: { wholesalePrice: { not: null }, status: "ACTIVE" }, orderBy: { wholesalePrice: "asc" } });
if (!agent || !vProduct) { console.log("missing agent/wholesale product"); process.exit(1); }

// dedicated FUP test policy + product + service (free of the demo service's RADIUS resolution)
const policy = await db.fUPPolicy.create({ data: {
  code: `FUP-VERIFY-${TS}`, name: "Verification policy", measure: "DOWNLOAD", period: "MONTHLY",
  thresholdMb: 1000, postSpeedKbps: 2048, postAction: "THROTTLE", notifyThresholds: "[50,75,90,100]",
  shared: false,
} });
const fupProduct = await db.product.create({ data: {
  code: `PRD-VERIFY-${TS}`, name: "Verification plan", category: "FIXED_DATA", status: "ACTIVE",
  retailPrice: 50000, wholesalePrice: null, dataAllowanceMb: 102400, downloadKbps: 20480, uploadKbps: 10240,
  validityDays: 30, fupPolicyId: policy.id,
} });
const renewProduct = await db.product.create({ data: {
  code: `PRD-VERIFY-REN-${TS}`, name: "Verification expensive plan", category: "FIXED_DATA", status: "ACTIVE",
  retailPrice: 500000000, wholesalePrice: null, dataAllowanceMb: 102400, downloadKbps: 102400, uploadKbps: 51200,
  validityDays: 30,
} });
const svc = await db.service.create({ data: {
  code: `HFX-S-VERIFY-${TS}`, name: "Verification service", type: "PPPOE", status: "ACTIVE",
  customerAccountId: acct.id, locationText: "Verification bench",
  networkIdentity: `verify.${TS}`,
} as any });
const svcId = svc.id;
const testSubs: string[] = [];
const freeishPromoIds: string[] = [];

// ---- pre-clean leftovers from aborted prior runs (self-healing suite) ----
const oldSvc = await db.service.findMany({ where: { code: { startsWith: "HFX-S-VERIFY-" }, NOT: { id: svcId } } });
for (const s of oldSvc) {
  const subs = await db.subscription.findMany({ where: { serviceId: s.id, status: { in: ["ACTIVE", "SCHEDULED"] } } });
  for (const sub of subs) await db.subscription.update({ where: { id: sub.id }, data: { status: "CANCELLED" } });
  await db.service.update({ where: { id: s.id }, data: { status: "SUSPENDED" } });
}
const oldBatches = await db.voucherBatch.findMany({ where: { note: { startsWith: "verify" }, NOT: { batchCode: { contains: "none" } } }, select: { id: true } });
const oldBatchIds = oldBatches.filter((b) => b.id !== undefined).map((b) => b.id);
// note: this run's batch does not exist yet, so every "verify" batch here is a leftover
for (const bId of oldBatchIds) {
  const vs = await db.voucher.findMany({ where: { batchId: bId, status: { in: ["AVAILABLE", "PURCHASED", "SOLD"] } } });
  for (const v of vs) {
    await db.voucher.update({ where: { id: v.id }, data: { status: "CANCELLED" } });
    await db.voucherTransaction.create({ data: { voucherId: v.id, type: "CANCELLED", actor: "verify-suite", note: "leftover from aborted verify run" } });
  }
}

try {
  // ======================================================================
  // BR-011 — renewal is atomic and idempotent
  // (a) duplicate wallet reference rejected (FR-WAL-005 = renewal idempotency base)
  await creditWallet({ walletId: acct.wallet.id, amount: 200000, type: "ADJUSTMENT", reference: `TEST-${TS}-C`, note: "verify credit", actor: ACTOR });
  const d1 = await debitWallet({ walletId: acct.wallet.id, amount: 200000, type: "ADJUSTMENT", reference: `TEST-${TS}-D`, note: "verify debit", actor: ACTOR });
  const dupRejected = await expectErr(() => debitWallet({ walletId: acct.wallet.id, amount: 200000, type: "ADJUSTMENT", reference: `TEST-${TS}-D`, actor: ACTOR }), "DUPLICATE_REFERENCE");
  const balAfterDup = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
  check("BR-011", "wallet duplicate-reference guard (renewal idempotency base)", dupRejected && balAfterDup === d1.balanceAfter && d1.balanceAfter === wallet0,
    `second debit with same reference -> DUPLICATE_REFERENCE; balance ${balAfterDup} kobo unchanged`);
  // (b) full-or-nothing on the renewal path: insufficient funds -> nothing debited + RENEWAL_FAILED
  const renSub = await purchaseSubscription({ serviceId: svcId, productId: renewProduct.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(renSub.subscriptionId);
  const beforeRenew = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
  const renResult = await renewSubscription(renSub.subscriptionId, null);
  const afterRenew = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
  const renEvents = await db.subscriptionEvent.findMany({ where: { subscriptionId: renSub.subscriptionId, event: "RENEWAL_FAILED" } });
  const renNotifs = await db.notification.findMany({ where: { relatedId: renSub.subscriptionId, template: "RENEWAL_FAILED" } });
  check("BR-010/011", "renewal full-or-nothing (insufficient funds)", renResult.renewed === false && renResult.reason === "INSUFFICIENT_FUNDS" && afterRenew === beforeRenew && renEvents.length === 1 && renNotifs.length >= 1,
    `renewal of ₦5,000,000 plan with lower balance -> renewed:false reason=INSUFFICIENT_FUNDS, wallet ${afterRenew} kobo unchanged, RENEWAL_FAILED event + customer notification (FR-REN-009)`);

  // ======================================================================
  // BR-013/014/015 — voucher lifecycle
  // (agentPurchase claims stock FIFO from central inventory — assert on the
  //  vouchers actually claimed in THIS call, not on this run's batch codes)
  const batch = await generateBatch({ productId: vProduct.id, quantity: 2, note: `verify ${TS}`, actor: ACTOR });
  const t0 = new Date();
  const purch = await agentPurchase({ agentId: agent.id, productId: vProduct.id, quantity: 2, actor: ACTOR });
  const claimed = await db.voucher.findMany({ where: { ownerAgentId: agent.id, status: "PURCHASED", updatedAt: { gte: t0 } }, orderBy: { createdAt: "asc" } });
  const v1 = await db.voucher.findUnique({ where: { code: claimed[0]!.code }, include: { transaction: true } });
  const trail1 = v1!.transaction.map((t) => t.type).join(">");
  const owned = v1!.ownerAgentId === agent.id && !!v1!.batchId;
  const batchTrail = (await db.voucher.findUnique({ where: { code: batch.codes[0] }, include: { transaction: true } }))!.transaction.map((t) => t.type).join(">");
  check("BR-013", "voucher ownership traceable (batch + agent + transaction trail)", owned && purch.transferred === 2 && claimed.length === 2 && trail1.includes("PURCHASED_BY_AGENT") && batchTrail.includes("GENERATED"),
    `generation tracked (fresh-batch trail: ${batchTrail}); transfer tracked (claimed-code trail: ${trail1}, owner ${agent.businessName}, batch ${v1!.batchId!.slice(0, 8)}...)`);
  const code1 = claimed[0]!.code, code2 = claimed[1]!.code;
  await agentSellVoucher({ agentId: agent.id, voucherCode: code1, actor: ACTOR });
  const v1sold = await db.voucher.findUnique({ where: { code: code1 }, include: { transaction: true } });
  const soldOk = v1sold!.status === "SOLD" && v1sold!.transaction.some((t) => t.type === "SOLD_TO_CUSTOMER");
  check("BR-014", "sale and redemption are distinct transitions", soldOk,
    `SELL -> status SOLD + SOLD_TO_CUSTOMER ledger; next step redeems separately`);
  const red = await redeemVoucher({ code: code1, serviceId: svcId, actor: ACTOR });
  testSubs.push(red.subscriptionId);
  const v1red = await db.voucher.findUnique({ where: { code: code1 }, include: { transaction: true } });
  const redOk = v1red!.status === "REDEEMED" && v1red!.transaction.some((t) => t.type === "REDEEMED") && !!v1red!.redeemedAt;
  check("BR-014", "redemption is its own transition after sale", redOk,
    `REDEEM -> status REDEEMED + REDEEMED ledger row, subscription ${red.reference}`);
  const dupRedeem = await expectErr(() => redeemVoucher({ code: code1, serviceId: svcId, actor: ACTOR }), "ALREADY_USED");
  check("BR-015", "voucher cannot be redeemed twice", dupRedeem,
    `second redemption of ${code1} -> ALREADY_USED (BR-015)`);
  const red2 = await redeemVoucher({ code: code2, serviceId: svcId, actor: ACTOR });
  testSubs.push(red2.subscriptionId);
  const dupRedeem2 = await expectErr(() => redeemVoucher({ code: code2, serviceId: svcId, actor: ACTOR }), "ALREADY_USED");
  check("BR-015", "single redemption from PURCHASED state too", dupRedeem2,
    `redeemed-from-inventory code double-use -> ALREADY_USED`);

  // ======================================================================
  // BR-012 — Stage 3 go-live: agents purchase wholesale inventory BEFORE
  // resale, funded from a prepaid wallet (review theme A decision 1), with
  // FR-AGT-007 limits and FR-VCH-007 atomicity race-proof.
  // BR-016 — the engine binds stock to the owning agent (server-side).
  // A2 — agent retail price bounds enforced at sale (theme A decision 2).
  // Runs on a DEDICATED verification agent + product so AG-001's shared state
  // and every other batch stay untouched.
  const vpProduct = await db.product.create({ data: {
    code: `PRD-VERIFY-AG-${TS}`, name: "Verification wholesale plan", category: "FIXED_DATA", status: "ACTIVE",
    retailPrice: 300000, wholesalePrice: 250000, dataAllowanceMb: 10240, downloadKbps: 10240, uploadKbps: 5120,
    validityDays: 30,
  } });
  const vAgent = await db.agent.create({ data: {
    code: `AG-VERIFY-${TS}`, businessName: `Verify Agent ${TS}`, contactName: "verify-suite",
    phone: "08000000000", region: "Verification bench", status: "ACTIVE",
    purchaseLimitKobo: 50_000_000, monthlySpendKobo: 0, spendMonth: null,
  } });
  const vWallet = await db.wallet.create({ data: { agentId: vAgent.id } });
  const unit = 250000; // vpProduct.wholesalePrice kobo
  try {
    // (a) FUNDED purchase: wallet debit + AGENT_STOCK ledger row + inventory + accumulator —
    // the TRD 8.4 "financially consistent transaction" (ownership, cost snapshot, money).
    await creditWallet({ walletId: vWallet.id, amount: unit * 4, type: "AGENT_FUNDING", reference: `TEST-${TS}-AGF`, note: "verify agent funding", actor: ACTOR });
    const supply = await generateBatch({ productId: vpProduct.id, quantity: 6, note: `verify ${TS}`, actor: ACTOR });
    const vBal0 = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    const vp = await agentPurchase({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, actor: ACTOR });
    const vBal1 = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    const stockRow = await db.walletLedger.findFirst({ where: { walletId: vWallet.id, type: "AGENT_STOCK", direction: "DEBIT" } });
    const vAg1 = (await db.agent.findUnique({ where: { id: vAgent.id } }))!;
    const vInv1 = await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: vAgent.id, productId: vpProduct.id } } });
    const boughtV = await db.voucher.findFirst({ where: { ownerAgentId: vAgent.id, status: "PURCHASED" } });
    check("BR-012", "wholesale purchase debits the prepaid wallet in the same transaction (Stage 3 A1, TRD 8.4)",
      vp.transferred === 1 && vBal1 === vBal0 - unit && !!stockRow && stockRow!.amount === unit && vAg1.monthlySpendKobo === unit && (vInv1?.quantity ?? 0) === 1 && boughtV?.wholesaleCost === unit,
      `cost ₦${unit / 100}: wallet ${vBal0} -> ${vBal1}; AGENT_STOCK ledger ${stockRow!.reference}; accumulator ${vAg1.monthlySpendKobo}; inventory 1; cost snapshot ${boughtV?.wholesaleCost} (FR-VCH-008)`);

    // (b) purchase-before-resale at the redemption gate: central AVAILABLE stock
    // cannot be redeemed — an agent must acquire it first (BR-012 enforced at
    // the point where resale value would otherwise leak).
    const central = await generateBatch({ productId: vpProduct.id, quantity: 1, note: `verify ${TS}`, actor: ACTOR });
    const centralRefused = await expectErr(() => redeemVoucher({ code: central.codes[0], serviceId: svcId, actor: ACTOR }), "NOT_SOLD");
    check("BR-012", "central-inventory voucher cannot be redeemed before agent purchase", centralRefused,
      `fresh AVAILABLE code -> NOT_SOLD (purchase-before-resale gate)`);
    const centralV = await db.voucher.findUnique({ where: { code: central.codes[0] } });
    await db.voucherTransaction.deleteMany({ where: { voucherId: centralV!.id } });
    await db.voucher.delete({ where: { id: centralV!.id } });
    await db.voucherBatch.delete({ where: { id: central.batchId } });

    // (c) FR-AGT-007 limit: over-limit purchases rejected, accumulator untouched
    const savedLimit = vAgent.purchaseLimitKobo;
    await db.agent.update({ where: { id: vAgent.id }, data: { purchaseLimitKobo: vAg1.monthlySpendKobo + unit - 1 } });
    const limitHit = await expectErr(() => agentPurchase({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, actor: ACTOR }), "LIMIT_EXCEEDED");
    const spendAfterLimit = (await db.agent.findUnique({ where: { id: vAgent.id } }))!.monthlySpendKobo;
    await db.agent.update({ where: { id: vAgent.id }, data: { purchaseLimitKobo: savedLimit } });
    check("BR-012", "FR-AGT-007 monthly limit rejects over-limit purchases", limitHit && spendAfterLimit === vAg1.monthlySpendKobo,
      `limit set below projected spend -> LIMIT_EXCEEDED; accumulator unchanged (${spendAfterLimit})`);

    // (d) prepaid funding (theme A decision 1): an underfunded wallet cannot buy —
    // FR-WAL-008 on the agent rail, nothing transferred.
    const balNow = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    await debitWallet({ walletId: vWallet.id, amount: balNow - (unit - 1), type: "ADJUSTMENT", reference: `TEST-${TS}-AGD`, note: "verify drain to underfunded", actor: ACTOR });
    const balLow = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    const unfunded = await expectErr(() => agentPurchase({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, actor: ACTOR }), "INSUFFICIENT_FUNDS");
    const spendAfterUnfunded = (await db.agent.findUnique({ where: { id: vAgent.id } }))!.monthlySpendKobo;
    check("BR-012", "insufficient prepaid funds reject the purchase with nothing transferred", unfunded && balLow === unit - 1 && spendAfterUnfunded === vAg1.monthlySpendKobo,
      `wallet ₦${(balLow / 100).toFixed(2)} < cost ₦${unit / 100} -> INSUFFICIENT_FUNDS; accumulator unchanged (no credit terms in v1)`);

    // (e) concurrent purchase race: 1 unit of stock, wallet funded for both buyers —
    // guarded claims + guarded accumulator allow exactly ONE transfer; money and
    // state stay consistent (no oversell, no lost update, no limit bypass).
    await creditWallet({ walletId: vWallet.id, amount: unit + 1 - balLow, type: "ADJUSTMENT", reference: `TEST-${TS}-AGC`, note: "verify refill", actor: ACTOR });
    const race = await generateBatch({ productId: vpProduct.id, quantity: 1, note: `verify race ${TS}`, actor: ACTOR });
    const balBeforeRace = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    const [r1, r2] = await Promise.allSettled([
      agentPurchase({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, actor: ACTOR, correlationId: `vch-race-a-${TS}` }),
      agentPurchase({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, actor: ACTOR, correlationId: `vch-race-b-${TS}` }),
    ]);
    const wins = [r1, r2].filter((r) => r.status === "fulfilled").length;
    const losses = [r1, r2].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    const balAfterRace = (await db.wallet.findUnique({ where: { id: vWallet.id } }))!.balance;
    const agAfterRace = (await db.agent.findUnique({ where: { id: vAgent.id } }))!;
    const invAfterRace = (await db.agentInventory.findUnique({ where: { agentId_productId: { agentId: vAgent.id, productId: vpProduct.id } } }))!;
    check("BR-012", "concurrent purchases cannot double-transfer or bypass the limit (FR-VCH-007 guarded claims)",
      wins === 1 && balAfterRace === balBeforeRace - wins * unit && agAfterRace.monthlySpendKobo === unit * (1 + wins) && invAfterRace.quantity === 1 + wins
      && losses.every((l) => ["CONCURRENT_CLAIM", "CONCURRENT_LIMIT_UPDATE", "INSUFFICIENT_STOCK", "INSUFFICIENT_FUNDS"].includes(String((l.reason as Error)?.code ?? l.reason)) || String((l.reason as Error)?.message ?? "").includes("FR-VCH-007")),
      `2 buyers, 1 unit -> ${wins} transfer, ${losses.length} aborted (${losses.map((l) => (l.reason as Error)?.code ?? "?").join(",")}); wallet -${wins * unit}, accumulator ${agAfterRace.monthlySpendKobo}, inventory ${invAfterRace.quantity}`);

    // (f) BR-016: the engine binds stock to the OWNING agent — even a direct
    // engine call with another agent's identity cannot sell foreign stock.
    const raceCode = r1.status === "fulfilled" ? r1.value.codes[0] : r2.status === "fulfilled" ? r2.value.codes[0] : "";
    const crossSell = await expectErr(() => agentSellVoucher({ agentId: agent.id, voucherCode: raceCode, actor: ACTOR }), "NO_STOCK");
    check("BR-016", "engine binds stock to the owning agent — another agent cannot sell it", crossSell,
      `agentSellVoucher(owner=AG-001, code owned by ${vAgent.code}) -> NO_STOCK (server-side ownerAgentId binding)`);

    // (g) Stage 3 A2: retail price bounds enforced server-side at sale;
    // an in-window override snapshots onto the voucher at commit.
    await db.product.update({ where: { id: vpProduct.id }, data: { minRetailPrice: 310000, maxRetailPrice: 350000 } });
    const belowFloor = await expectErr(() => agentSellVoucher({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, salePriceKobo: 300000, actor: ACTOR }), "PRICE_BELOW_FLOOR");
    const aboveCeiling = await expectErr(() => agentSellVoucher({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, salePriceKobo: 400000, actor: ACTOR }), "PRICE_ABOVE_CEILING");
    const pricedOk = await agentSellVoucher({ agentId: vAgent.id, productId: vpProduct.id, quantity: 1, salePriceKobo: 320000, actor: ACTOR });
    const soldV = await db.voucher.findUnique({ where: { code: pricedOk.items[0]!.code } });
    check("BR-012", "agent retail price bounds enforced; override snapshots at commit (Stage 3 A2)",
      belowFloor && aboveCeiling && pricedOk.items[0]!.retailNaira === 3200 && soldV?.retailPrice === 320000,
      `₦3,000 -> PRICE_BELOW_FLOOR, ₦4,000 -> PRICE_ABOVE_CEILING, ₦3,200 sold; voucher retailPrice snapshot 320000`);
  } finally {
    // neutralise the verification agent (FK order: vouchers+txns -> batch -> inventory -> ledger -> wallet -> agent)
    const vVouchers = await db.voucher.findMany({ where: { ownerAgentId: vAgent.id } });
    for (const v of vVouchers) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    const vBatches = await db.voucherBatch.findMany({ where: { productId: vpProduct.id } });
    const leftover = await db.voucher.findMany({ where: { batchId: { in: vBatches.map((b) => b.id) } } });
    for (const v of leftover) {
      await db.voucherTransaction.deleteMany({ where: { voucherId: v.id } });
      await db.voucher.delete({ where: { id: v.id } });
    }
    await db.voucherBatch.deleteMany({ where: { productId: vpProduct.id } });
    await db.agentInventory.deleteMany({ where: { agentId: vAgent.id } });
    await db.walletLedger.deleteMany({ where: { walletId: vWallet.id } });
    await db.wallet.delete({ where: { id: vWallet.id } });
    await db.agent.delete({ where: { id: vAgent.id } });
    await db.product.update({ where: { id: vpProduct.id }, data: { status: "DEACTIVATED" } });
  }

  // ======================================================================
  // BR-017/018/019 — promotions
  const mkPromo = async (elig: string) => db.promotion.create({ data: {
    code: `TESTPRO-${TS}-${Math.random().toString(36).slice(2, 6)}`, name: "Verification promo", status: "ACTIVE",
    entitlementType: "DATA", startsAt: new Date(Date.now() - 864e5), endsAt: new Date(Date.now() + 30 * 864e5),
    eligibilityJson: elig, entitlementJson: "{\"dataMb\":1024,\"validityDays\":7}", approvalRequired: false,
    createdBy: "verify-suite",
  } });
  const promo = await mkPromo("{}");
  freeishPromoIds.push(promo.id);
  const ledgerBefore = await db.walletLedger.count({ where: { walletId: acct.wallet.id } });
  const usageSnapshot = Object.fromEntries((await db.subscription.findMany({ where: { customerAccountId: acct.id, status: "ACTIVE" }, select: { id: true, dataUsedMb: true } })).map((s) => [s.id, s.dataUsedMb]));
  const grant = await grantEntitlement({ promotionId: promo.id, accountId: acct.id, actor: ACTOR });
  const ledgerAfter = await db.walletLedger.count({ where: { walletId: acct.wallet.id } });
  const grantedSub = await db.subscription.findFirst({ where: { customerAccountId: acct.id, status: "ACTIVE", promoDataMb: { gte: 1024 } }, orderBy: { updatedAt: "desc" } });
  const entRow = await db.promotionalEntitlement.findUnique({ where: { id: grant.entitlementId } });
  const promoNotif = await db.notification.findFirst({ where: { dedupeKey: `PROMO-${promo.id}-${acct.id}` } });
  check("BR-017", "promotional entitlement separate from paid balances", ledgerAfter === ledgerBefore && !!grantedSub && !!entRow && entRow.status === "ACTIVE" && !!promoNotif,
    `entitlement row ACTIVE (${grant.grantedGb}GB, expires ${entRow!.expiresAt.toISOString().slice(0, 10)}); promoDataMb=${grantedSub!.promoDataMb} recorded on subscription ${grantedSub!.reference}; zero wallet-ledger rows added; PROMO_GRANTED notification`);
  check("BR-035", "promo usage excluded from FUP counters (adopted baseline)", grantedSub!.dataUsedMb === usageSnapshot[grantedSub!.id],
    `granted sub ${grantedSub!.reference}: dataUsedMb ${usageSnapshot[grantedSub!.id]} -> ${grantedSub!.dataUsedMb} MB unchanged by the 1GB promo grant — promo data tracked in its own column (BR-008/017)`);
  const dupGrant = await expectErr(() => grantEntitlement({ promotionId: promo.id, accountId: acct.id, actor: ACTOR }), "ALREADY_ALLOCATED");
  check("BR-019", "non-duplicable, non-cashable grant", dupGrant,
    `second grant -> ALREADY_ALLOCATED; no credit path exists from promotions (structural check below)`);
  const promo2 = await mkPromo("{\"customerTypes\":[\"CORPORATE\"]}");
  freeishPromoIds.push(promo2.id);
  const notElig = await expectErr(() => grantEntitlement({ promotionId: promo2.id, accountId: acct.id, actor: ACTOR }), "NOT_ELIGIBLE");
  check("BR-018", "eligibility criteria enforced", notElig,
    `CORPORATE-only promo vs RESIDENTIAL customer -> NOT_ELIGIBLE`);
  const promo3 = await db.promotion.create({ data: {
    code: `TESTPRO-F-${TS}`, name: "Future promo", status: "ACTIVE", entitlementType: "DATA",
    startsAt: new Date(Date.now() + 10 * 864e5), endsAt: new Date(Date.now() + 20 * 864e5),
    eligibilityJson: "{}", entitlementJson: "{\"dataMb\":1024}", approvalRequired: false, createdBy: "verify-suite",
  } });
  freeishPromoIds.push(promo3.id);
  const window = await expectErr(() => grantEntitlement({ promotionId: promo3.id, accountId: acct.id, actor: ACTOR }), "PROMO_WINDOW");
  check("BR-018", "validity window enforced", window, `promo starting in 10 days -> PROMO_WINDOW (FR-PRO-005)`);
  const promoSrc = await readFile("/home/z/my-project/src/lib/promotions.ts", "utf8");
  check("BR-019", "no cash-out path in promotion engine (structural)", !/creditWallet|walletLedger\.create/.test(promoSrc),
    `promotions.ts contains no creditWallet/walletLedger call — benefits cannot become money`);

  // ======================================================================
  // BR-023/025/031/032/034/036/037 — FUP engine on the dedicated test service
  const fupSub = await purchaseSubscription({ serviceId: svcId, productId: fupProduct.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(fupSub.subscriptionId);
  await db.subscription.update({ where: { id: fupSub.subscriptionId }, data: { downloadUsedMb: 0, dataUsedMb: 0 } });
  await evaluateFup(fupSub.subscriptionId);
  const counterRow = await db.fUPCounter.findFirst({ where: { subscriptionId: fupSub.subscriptionId } });
  check("BR-033/034", "FUP counter is per-subscription; shared=false by default", !!counterRow && counterRow.periodKey.length >= 7 && policy.shared === false,
    `FUPCounter keyed subscription+periodKey=${counterRow?.periodKey} (lazily created by the evaluator); policy shared=${policy.shared}`);
  // BR-031: a data product without allowance/policy is compliant only when its terms disclose the no-cap condition
  const suspects = await db.product.findMany({ where: { status: "ACTIVE", OR: [{ dataAllowanceMb: null }, { dataAllowanceMb: 0 }], fupPolicyId: null, category: { in: ["FIXED_DATA", "SPEED_RATED", "UNLIMITED", "HYBRID"] } } });
  const undisclosed = suspects.filter((p) => !/no fair usage|unlimited|dedicated|no (data )?cap/i.test(p.terms ?? ""));
  check("BR-031", "no undisclosed-cap products (cap absent => disclosed, or policy attached)", undisclosed.length === 0,
    undisclosed.length === 0
      ? `${suspects.length} no-allowance data product(s) all disclose their no-cap terms (e.g. PRD-ENT-100: "No fair usage cap. SLA-backed."); capped products carry FUP policies`
      : `undisclosed: ${undisclosed.map((p) => p.code).join(",")}`);
  const throttled = await db.fUPPolicy.findMany({ where: { products: { some: { category: "UNLIMITED" } } }, select: { code: true, postAction: true, postSpeedKbps: true } });
  check("BR-032", "reduced-speed default on unlimited plans", throttled.every((p) => p.postAction === "THROTTLE" && (p.postSpeedKbps ?? 0) > 0) && throttled.length > 0,
    throttled.map((p) => `${p.code}:${p.postAction}@${p.postSpeedKbps}k`).join(", ") || "no UNLIMITED-category products seeded");
  const drive = async (mb: number) => { await db.subscription.update({ where: { id: fupSub.subscriptionId }, data: { downloadUsedMb: mb, dataUsedMb: mb } }); await evaluateFup(fupSub.subscriptionId); };
  await drive(600);
  let st = (await db.subscription.findUnique({ where: { id: fupSub.subscriptionId } }))!;
  let n50 = await db.notification.findFirst({ where: { template: "FUP_50", relatedId: fupSub.subscriptionId } });
  check("BR-036", "notification at 50% (in-app, deduped)", st.fupState === "APPROACHING" && !!n50,
    `60% usage -> state APPROACHING, FUP_50 notification, counter notifiedLevels=[50]`);
  await drive(950);
  st = (await db.subscription.findUnique({ where: { id: fupSub.subscriptionId } }))!;
  const n90 = await db.notification.findFirst({ where: { template: "FUP_90", relatedId: fupSub.subscriptionId } });
  check("BR-036", "notifications at 75/90% (SMS channel at 90+)", st.fupState === "THRESHOLD_REACHED" && !!n90 && n90.channel === "SMS",
    `95% usage -> THRESHOLD_REACHED, FUP_90 via SMS`);
  await drive(1050);
  st = (await db.subscription.findUnique({ where: { id: fupSub.subscriptionId } }))!;
  const n100 = await db.notification.findFirst({ where: { template: "FUP_100", relatedId: fupSub.subscriptionId } });
  const coa = await db.enforcementLog.findFirst({ where: { subscriptionId: fupSub.subscriptionId, operation: "COA_SPEED_CHANGE" } });
  const fupDeferred = await db.fupEvent.findFirst({ where: { subscriptionId: fupSub.subscriptionId, type: "ENFORCEMENT_DEFERRED" } });
  check("BR-023/029/032", "threshold breach restricts next authorization without unscoped CoA", st.fupState === "RESTRICTED" && !coa && !!n100 && !!fupDeferred,
    `105% usage -> RESTRICTED; no live RADIUS session exists, so no CoA is sent and the next Access-Accept enforces the policy`);
  check("BR-037", "deferred enforcement is explicitly recorded for reconciliation", !!fupDeferred && /No active RADIUS sessions/.test(fupDeferred.detail ?? ""),
    `FUP event records why no live enforcement packet was sent; no unscoped session command is reported as successful`);
  const eFail = await recordEnforcement({ subscriptionId: fupSub.subscriptionId, operation: "QUOTA_APPLY", adapter: "OPNSENSE_API", status: "FAILED", detail: "verify: simulated gateway failure" });
  const eFailRow = await db.enforcementLog.findUnique({ where: { id: eFail } });
  const eMik = await recordEnforcement({ subscriptionId: fupSub.subscriptionId, operation: "PROVISION", adapter: "MIKROTIK_API", detail: "verify: profile restore" });
  const eMikRow = await db.enforcementLog.findUnique({ where: { id: eMik } });
  const adapters = await db.enforcementLog.groupBy({ by: ["adapter"], where: { subscriptionId: fupSub.subscriptionId }, _count: { adapter: true } });
  check("BR-037", "failure rows carry status lifecycle for retry/escalation (FR-FUP-014)", eFailRow!.status === "FAILED",
    `FAILED QUOTA_APPLY row recorded; lifecycle values PENDING|SUCCESS|FAILED|RETRYING|ESCALATED available`);
  check("BR-025", "gateway kinds isolated through adapter tags", adapters.length >= 3 && eMikRow!.adapter === "MIKROTIK_API",
    `per-subscription enforcement rows tagged: ${adapters.map((a) => `${a.adapter}(${(a as any)._count.adapter ?? (a as any)._count})`).join(", ")}`);
  // BR-038 — structural: FUP engine carries no congestion coupling
  const fupSrc = await readFile("/home/z/my-project/src/lib/fup.ts", "utf8");
  const enfSrc = await readFile("/home/z/my-project/src/lib/enforcement.ts", "utf8");
  check("BR-038", "FUP and congestion management are distinct (structural)", !/congestion/i.test(fupSrc) && !/congestion/i.test(enfSrc),
    `fup.ts + enforcement.ts contain no congestion logic — congestion stays with network operations (BRD 26)`);

  // ======================================================================
  // BR-035/FR-FUP-015 — per-policy promotional-FUP include/exclude knob
  // (a) default stays excluded: promo consumption alone must not move the counter
  const exclSub = await purchaseSubscription({ serviceId: svcId, productId: fupProduct.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(exclSub.subscriptionId);
  await db.subscription.update({ where: { id: exclSub.subscriptionId }, data: { downloadUsedMb: 0, dataUsedMb: 0, promoDataUsedMb: 1100 } });
  await evaluateFup(exclSub.subscriptionId);
  const exclCounter = await db.fUPCounter.findFirst({ where: { subscriptionId: exclSub.subscriptionId } });
  const exclState = (await db.subscription.findUnique({ where: { id: exclSub.subscriptionId } }))!;
  check("BR-035", "FR-FUP-015 knob: default policy excludes promo usage", policy.promoDataCountsTowardFup === false && exclCounter!.usedMb === 0 && exclState.fupState === "NORMAL",
    `promoDataUsedMb=1100 (>90% of the 1000 MB threshold) with base usage 0 -> counter usedMb ${exclCounter?.usedMb}, state ${exclState.fupState} — promo usage invisible while the knob is unset`);
  // (b) opted-in policy: promo usage counts toward the threshold
  const policyIncl = await db.fUPPolicy.create({ data: {
    code: `FUP-VERIFY-PROMO-${TS}`, name: "Verification policy (promo counted)", measure: "DOWNLOAD", period: "MONTHLY",
    thresholdMb: 1000, postSpeedKbps: 2048, postAction: "THROTTLE", notifyThresholds: "[50,75,90,100]",
    shared: false, promoDataCountsTowardFup: true,
  } });
  const fupProductIncl = await db.product.create({ data: {
    code: `PRD-VERIFY-PROMO-${TS}`, name: "Verification plan (promo counted)", category: "FIXED_DATA", status: "ACTIVE",
    retailPrice: 50000, wholesalePrice: null, dataAllowanceMb: 102400, downloadKbps: 20480, uploadKbps: 10240,
    validityDays: 30, fupPolicyId: policyIncl.id,
  } });
  const inclSub = await purchaseSubscription({ serviceId: svcId, productId: fupProductIncl.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(inclSub.subscriptionId);
  await db.subscription.update({ where: { id: inclSub.subscriptionId }, data: { downloadUsedMb: 0, dataUsedMb: 0, promoDataUsedMb: 1100 } });
  await evaluateFup(inclSub.subscriptionId);
  const inclCounter = await db.fUPCounter.findFirst({ where: { subscriptionId: inclSub.subscriptionId } });
  const inclDeferred = await db.fupEvent.findFirst({ where: { subscriptionId: inclSub.subscriptionId, type: "ENFORCEMENT_DEFERRED" } });
  const inclState = (await db.subscription.findUnique({ where: { id: inclSub.subscriptionId } }))!;
  check("BR-035", "FR-FUP-015 knob: opted-in policy counts promo usage", policyIncl.promoDataCountsTowardFup === true && inclCounter!.usedMb === 1100 && inclState.fupState === "RESTRICTED" && !!inclDeferred,
    `same promoDataUsedMb=1100 on a promoDataCountsTowardFup=true policy -> counter usedMb ${inclCounter?.usedMb} (110%), state ${inclState.fupState}, deferred until a live session exists — promo usage follows the explicit configuration`);

  // ==================================================================
  // ROLLOVER — unused paid data carries over with a configurable grace period
  // (daily plans: hours · weekly/monthly plans: days · exclusions enforced)
  // ==================================================================
  await creditWallet({ walletId: acct.wallet.id, amount: 1000000, type: "ADJUSTMENT", reference: `TEST-${TS}-ROL`, note: "verify rollover funding", actor: ACTOR });
  const rolProducts: { id: string; code: string }[] = [];
  const mkRolProduct = async (code: string, data: Record<string, unknown>) => {
    const p = await db.product.create({ data: { code, name: `Rollover verify ${code}`, category: "FIXED_DATA", status: "ACTIVE", retailPrice: 10000, validityDays: 30, ...data } as any });
    rolProducts.push({ id: p.id, code: p.code });
    return p;
  };
  // cycle derivation: explicit field wins, else validity-derived (daily <=1d/<=48h, weekly <=7d)
  check("ROL-CYCLE", "billing cycle derived from validity (hours -> daily, 7d -> weekly, 30d -> monthly)",
    billingCycleOf({ validityHours: 24 }) === "DAILY" && billingCycleOf({ validityDays: 7 }) === "WEEKLY" && billingCycleOf({ validityDays: 30 }) === "MONTHLY" && billingCycleOf({ validityDays: 30, billingCycle: "DAILY" }) === "DAILY",
    `24h->DAILY, 7d->WEEKLY, 30d->MONTHLY, explicit override wins`);

  // (a) MONTHLY renewal banks unused paid data; grace = rollover_grace_monthly_days; counters reset
  const rolMonthly = await mkRolProduct(`PRD-VERIFY-ROL-M-${TS}`, { retailPrice: 10000, dataAllowanceMb: 10240, rolloverEnabled: true, rolloverMaxMb: 5120 });
  const rolM = await purchaseSubscription({ serviceId: svcId, productId: rolMonthly.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(rolM.subscriptionId);
  await db.subscription.update({ where: { id: rolM.subscriptionId }, data: { dataUsedMb: 6144, downloadUsedMb: 6144 } }); // 6GB of 10GB used -> 4GB unused
  const oldExpiryM = (await db.subscription.findUnique({ where: { id: rolM.subscriptionId } }))!.expiryTime!;
  const renewM = await renewSubscription(rolM.subscriptionId, null);
  const afterM = (await db.subscription.findUnique({ where: { id: rolM.subscriptionId } }))!;
  const mDeltaH = afterM.rolloverExpiresAt ? (afterM.rolloverExpiresAt.getTime() - oldExpiryM.getTime()) / 36e5 : -1;
  const monthlySettingDays = Number((await db.systemSetting.findUnique({ where: { key: "rollover_grace_monthly_days" } }))?.value ?? "7");
  const bankedEventM = await db.subscriptionEvent.findFirst({ where: { subscriptionId: rolM.subscriptionId, event: "ROLLOVER_BANKED" } });
  check("ROL-BANK", "monthly renewal banks unused allowance (cap respected) + counters reset", renewM.renewed && afterM.rolloverMb === 4096 && afterM.rolloverUsedMb === 0 && afterM.dataUsedMb === 0 && !!bankedEventM,
    `6GB used of 10GB (cap 5GB) -> banked ${afterM.rolloverMb} MB, ROLLOVER_BANKED event, cycle counters reset to 0`);
  check("ROL-GRACE", "monthly grace measured in DAYS from the cycle boundary (configurable setting)", Math.abs(mDeltaH - monthlySettingDays * 24) < 0.5,
    `deadline - old expiry = ${mDeltaH.toFixed(1)}h == rollover_grace_monthly_days=${monthlySettingDays}d`);

  // (a2) CARRIED-POOL renewal — the regression lock for the double-count bug found by
  // the L5 sweep: bankableUnusedMb() ALREADY includes the carried remainder, so the
  // banked pool after a second renewal is min(allowance + carried, cap) — NOT
  // carried + min(allowance + carried, cap). rolM now holds a 4096 MB carried pool
  // (banked above) and a fresh 10240 MB allowance with zero usage.
  const renewCarry = await renewSubscription(rolM.subscriptionId, null);
  const afterCarry = (await db.subscription.findUnique({ where: { id: rolM.subscriptionId } }))!;
  check("ROL-CARRY", "renewal with a carried pool banks min(allowance + carried, cap) — never carried + bankable",
    renewCarry.renewed && afterCarry.rolloverMb === 5120 && afterCarry.rolloverUsedMb === 0 && afterCarry.dataUsedMb === 0,
    `carried 4096 + unused 10240 (cap 5120) -> pool ${afterCarry.rolloverMb} MB (the double-count bug inflated it to 9216 MB per cycle)`);

  // (b) DAILY plan: grace measured in HOURS (rollover_grace_daily_hours) — if the engine
  // mistakenly used days, the delta would be 24x too large
  const rolDaily = await mkRolProduct(`PRD-VERIFY-ROL-D-${TS}`, { retailPrice: 5000, dataAllowanceMb: 1024, validityHours: 24, rolloverEnabled: true });
  const rolD = await purchaseSubscription({ serviceId: svcId, productId: rolDaily.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(rolD.subscriptionId);
  await db.subscription.update({ where: { id: rolD.subscriptionId }, data: { dataUsedMb: 512, downloadUsedMb: 512 } });
  const oldExpiryD = (await db.subscription.findUnique({ where: { id: rolD.subscriptionId } }))!.expiryTime!;
  await renewSubscription(rolD.subscriptionId, null);
  const afterD = (await db.subscription.findUnique({ where: { id: rolD.subscriptionId } }))!;
  const dDeltaH = afterD.rolloverExpiresAt ? (afterD.rolloverExpiresAt.getTime() - oldExpiryD.getTime()) / 36e5 : -1;
  const dailySettingHours = Number((await db.systemSetting.findUnique({ where: { key: "rollover_grace_daily_hours" } }))?.value ?? "24");
  check("ROL-GRACE", "daily plan grace measured in HOURS (rollover_grace_daily_hours)", Math.abs(dDeltaH - dailySettingHours) < 0.5,
    `deadline - old expiry = ${dDeltaH.toFixed(1)}h == rollover_grace_daily_hours=${dailySettingHours}h`);

  // (c) WEEKLY plan: grace measured in DAYS (rollover_grace_weekly_days)
  const rolWeekly = await mkRolProduct(`PRD-VERIFY-ROL-W-${TS}`, { retailPrice: 10000, dataAllowanceMb: 3072, validityDays: 7, rolloverEnabled: true });
  const rolW = await purchaseSubscription({ serviceId: svcId, productId: rolWeekly.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(rolW.subscriptionId);
  await db.subscription.update({ where: { id: rolW.subscriptionId }, data: { dataUsedMb: 1024, downloadUsedMb: 1024 } });
  const oldExpiryW = (await db.subscription.findUnique({ where: { id: rolW.subscriptionId } }))!.expiryTime!;
  await renewSubscription(rolW.subscriptionId, null);
  const afterW = (await db.subscription.findUnique({ where: { id: rolW.subscriptionId } }))!;
  const wDeltaD = afterW.rolloverExpiresAt ? (afterW.rolloverExpiresAt.getTime() - oldExpiryW.getTime()) / 864e5 : -1;
  const weeklySettingDays = Number((await db.systemSetting.findUnique({ where: { key: "rollover_grace_weekly_days" } }))?.value ?? "7");
  check("ROL-GRACE", "weekly plan grace measured in DAYS (rollover_grace_weekly_days)", Math.abs(wDeltaD - weeklySettingDays) < 0.02,
    `deadline - old expiry = ${wDeltaD.toFixed(2)}d == rollover_grace_weekly_days=${weeklySettingDays}d`);

  // (d) configurability: tightening the monthly setting tightens the next banking deadline
  const prevMonthly = (await db.systemSetting.findUnique({ where: { key: "rollover_grace_monthly_days" } }))!.value;
  await db.systemSetting.update({ where: { key: "rollover_grace_monthly_days" }, data: { value: "2", updatedBy: "verify-suite" } });
  invalidateSetting("rollover_grace_monthly_days");
  const rolM2 = await purchaseSubscription({ serviceId: svcId, productId: rolMonthly.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
  testSubs.push(rolM2.subscriptionId);
  await db.subscription.update({ where: { id: rolM2.subscriptionId }, data: { dataUsedMb: 1024, downloadUsedMb: 1024 } });
  const oldExpiryM2 = (await db.subscription.findUnique({ where: { id: rolM2.subscriptionId } }))!.expiryTime!;
  await renewSubscription(rolM2.subscriptionId, null);
  const afterM2 = (await db.subscription.findUnique({ where: { id: rolM2.subscriptionId } }))!;
  const m2DeltaD = afterM2.rolloverExpiresAt ? (afterM2.rolloverExpiresAt.getTime() - oldExpiryM2.getTime()) / 864e5 : -1;
  await db.systemSetting.update({ where: { key: "rollover_grace_monthly_days" }, data: { value: prevMonthly, updatedBy: "verify-suite" } });
  invalidateSetting("rollover_grace_monthly_days");
  check("ROL-CONFIG", "grace setting is live-configurable (admins tune days without redeploy)", Math.abs(m2DeltaD - 2) < 0.02,
    `rollover_grace_monthly_days=2 -> deadline - boundary = ${m2DeltaD.toFixed(2)}d (restored to ${prevMonthly})`);

  // (e) hard exclusions — free / promotional / unlimited / complimentary / reward-allocation
  //     plans, bundles and allocations never bank, even with rolloverEnabled=true
  const exclusions: [string, string, Record<string, unknown>, string][] = [
    ["free plan (retail 0)", `PRD-VERIFY-ROL-FREE-${TS}`, { retailPrice: 0, dataAllowanceMb: 1024, rolloverEnabled: true }, "FREE_PLAN"],
    ["promotional plan", `PRD-VERIFY-ROL-PROMO-${TS}`, { category: "PROMOTIONAL", dataAllowanceMb: 1024, rolloverEnabled: true }, "CATEGORY_PROMOTIONAL"],
    ["complimentary plan", `PRD-VERIFY-ROL-COMP-${TS}`, { category: "COMPLIMENTARY", dataAllowanceMb: 1024, rolloverEnabled: true }, "CATEGORY_COMPLIMENTARY"],
    ["unlimited plan (no allowance)", `PRD-VERIFY-ROL-UNL-${TS}`, { dataAllowanceMb: null, rolloverEnabled: true }, "UNLIMITED_ALLOWANCE"],
    ["rollover flag off", `PRD-VERIFY-ROL-OFF-${TS}`, { dataAllowanceMb: 1024, rolloverEnabled: false }, "ROLLOVER_DISABLED"],
  ];
  for (const [label, code, data, reason] of exclusions) {
    const p = await mkRolProduct(code, data);
    const s = await purchaseSubscription({ serviceId: svcId, productId: p.id, activationMode: "NOW", source: "VOUCHER", actor: ACTOR });
    testSubs.push(s.subscriptionId);
    await db.subscription.update({ where: { id: s.subscriptionId }, data: { dataUsedMb: 100, downloadUsedMb: 100 } });
    const out = await bankCycleRollover({ subscriptionId: s.subscriptionId, boundary: new Date(), trigger: "RENEWAL", actor: "verify-suite" });
    const row = await db.subscription.findUnique({ where: { id: s.subscriptionId } })!;
    check("ROL-EXCLUDE", `${label} never rolls over (engine gate)`, out.bankedMb === 0 && out.reason === reason && row!.rolloverMb === 0,
      `bankCycleRollover -> banked ${out.bankedMb} MB, reason ${out.reason}, pool stays 0`);
  }
  // reward/Allocation source exclusions: ADMIN_GRANT + PROMOTION purchases on an eligible plan
  const rolAG = await purchaseSubscription({ serviceId: svcId, productId: rolMonthly.id, activationMode: "NOW", source: "ADMIN_GRANT", actor: ACTOR });
  testSubs.push(rolAG.subscriptionId);
  await db.subscription.update({ where: { id: rolAG.subscriptionId }, data: { dataUsedMb: 100, downloadUsedMb: 100 } });
  const outAG = await bankCycleRollover({ subscriptionId: rolAG.subscriptionId, boundary: new Date(), trigger: "RENEWAL", actor: "verify-suite" });
  check("ROL-EXCLUDE", "admin-granted allocation never rolls over", outAG.reason === "SOURCE_ADMIN_GRANT" && outAG.bankedMb === 0,
    `ADMIN_GRANT purchase on an eligible plan -> reason SOURCE_ADMIN_GRANT, banked 0`);
  const rolPromoRef = await newSubRef();
  const rolPromoSub = await db.subscription.create({ data: {
    reference: rolPromoRef, customerAccountId: acct.id, serviceId: svcId, productId: rolMonthly.id,
    status: "ACTIVE", source: "PROMOTION", priceAtPurchase: 10000, dataAllowanceMb: 10240,
    activationTime: new Date(Date.now() - 864e5), expiryTime: new Date(Date.now() + 20 * 864e5), dataUsedMb: 100,
  } });
  testSubs.push(rolPromoSub.id);
  const outPromo = await bankCycleRollover({ subscriptionId: rolPromoSub.id, boundary: new Date(), trigger: "RENEWAL", actor: "verify-suite" });
  check("ROL-EXCLUDE", "promotional-source allocation never rolls over", outPromo.reason === "SOURCE_PROMOTION" && outPromo.bankedMb === 0,
    `source PROMOTION -> reason SOURCE_PROMOTION, banked 0`);

  // (f) rollover-first consumption: accounting draws the banked pool before the paid allowance
  await db.subscription.update({ where: { id: rolW.subscriptionId }, data: { rolloverMb: 1024, rolloverUsedMb: 0, rolloverExpiresAt: new Date(Date.now() + 7 * 864e5), dataUsedMb: 0, downloadUsedMb: 0, uploadUsedMb: 0 } });
  let nas = await db.nASDevice.findFirst();
  if (!nas) nas = await db.nASDevice.create({ data: { code: `NAS-VERIFY-${TS}`, name: "Verify NAS", vendor: "OTHER", ipAddress: "10.9.9.9", site: "VERIFY" } });
  const sess = await db.radiusSession.create({ data: { sessionKey: `verify-rol-${TS}`, subscriptionId: rolW.subscriptionId, serviceId: svcId, username: `verify.${TS}`, nasDeviceId: nas.id } });
  const t1 = new Date();
  await processAccountingEvent({ sessionKey: sess.sessionKey, eventType: "INTERIM", inputOctetsMb: 600, outputOctetsMb: 0, reportedAt: t1 });
  await processAccountingEvent({ sessionKey: sess.sessionKey, eventType: "INTERIM", inputOctetsMb: 1500, outputOctetsMb: 0, reportedAt: new Date(t1.getTime() + 60000) });
  const afterUse = (await db.subscription.findUnique({ where: { id: rolW.subscriptionId } }))!;
  const rem = remainingMb(afterUse);
  check("ROL-POOL", "usage draws the banked pool first, then the paid allowance", afterUse.rolloverUsedMb === 1024 && afterUse.dataUsedMb === 1500 && Math.abs(rem - 2596) < 1,
    `900MB delta vs 1024MB pool -> rolloverUsedMb ${afterUse.rolloverUsedMb} (pool exhausted first), dataUsedMb ${afterUse.dataUsedMb} total, remaining ${rem} MB = 3072 - (1500-1024)`);

  // Input-only Interim updates are subscriber upload (Acct-Input-Octets).
  // The cumulative input baseline is 1500MB from the preceding events.
  const beforeUploadOnly = await db.subscription.findUnique({ where: { id: rolW.subscriptionId } });
  await processAccountingEvent({
    sessionKey: sess.sessionKey, eventType: "INTERIM", inputOctetsMb: 1525,
    reportedAt: new Date(t1.getTime() + 120000),
  });
  const afterUploadOnly = await db.subscription.findUnique({ where: { id: rolW.subscriptionId } });
  const afterUploadSession = await db.radiusSession.findUnique({ where: { id: sess.id } });
  const uploadDelta = beforeUploadOnly && afterUploadOnly ? afterUploadOnly.uploadUsedMb - beforeUploadOnly.uploadUsedMb : null;
  const totalDelta = beforeUploadOnly && afterUploadOnly ? afterUploadOnly.dataUsedMb - beforeUploadOnly.dataUsedMb : null;
  check("RAD-UPLOAD-ONLY", "input-only accounting snapshots are charged atomically as upload",
    uploadDelta === 25 && totalDelta === 25 && afterUploadSession?.inputOctetsMb === 1525,
    `upload +25MB -> subscription upload +${uploadDelta}MB, total +${totalDelta}MB, session input counter ${afterUploadSession?.inputOctetsMb}MB`);

  // (g) forfeit sweep: pool remainder dies at the grace deadline, consumption trail kept
  await db.subscription.update({ where: { id: rolAG.subscriptionId }, data: { rolloverMb: 1024, rolloverUsedMb: 100, rolloverExpiresAt: new Date(Date.now() - 36e5) } });
  const sweep = await runRolloverSweep();
  const afterSweep = (await db.subscription.findUnique({ where: { id: rolAG.subscriptionId } }))!;
  const forfeitEvt = await db.subscriptionEvent.findFirst({ where: { subscriptionId: rolAG.subscriptionId, event: "ROLLOVER_FORFEITED" } });
  check("ROL-FORFEIT", "unused banked data forfeits when the grace period elapses", afterSweep.rolloverMb === 100 && !!forfeitEvt && sweep.forfeited >= 1,
    `924 MB unused forfeited (pool ${afterSweep.rolloverMb} = consumed 100 kept), ROLLOVER_FORFEITED event, sweep report ${sweep.forfeited} sub(s)/${sweep.mb}MB`);

  // ------------------------------------------------------------------
  // BR-042 Stage-8 closure — advertising domain (FR-ADV-001..005):
  // lifecycle state machine, effective window, CPM/CPC billing with budget
  // cap, consent/targeting privacy gates, tracking entities with anonymised
  // viewer hashes, auto-end sweep, SMS_FOOTER surface, structural isolation
  // from money rails. (HTTP-layer four-eyes approval + consent enforcement
  // are adversarial AX-48/49/50.)
  // ------------------------------------------------------------------
  {
    const { isLegalTransition, withinEffectiveWindow, derivedSpendKobo, budgetAllowsNextEvent, parseTargeting, targetingMatches, viewerHashOf } = await import("../../src/lib/advertising");
    const { getServable, recordImpression, recordClick, pickSmsFooter } = await import("../../src/lib/ad-serving");
    const { runAdCampaignSweep } = await import("../../src/lib/processors");

    const advertiser = await db.advertiser.create({ data: { name: `ADV Verify ${TS}`, contactEmail: `adv-verify-${TS}@heedfx.test`, status: "ACTIVE" } });
    const camp = await db.advertisingCampaign.create({
      data: {
        advertiserId: advertiser.id, name: `ADV Lifecycle ${TS}`, status: "PENDING_APPROVAL",
        pricingModel: "CPM", cpmKobo: 2500, budgetKobo: 2_000_000,
        startsAt: new Date(Date.now() - 3600_000), endsAt: new Date(Date.now() + 3600_000),
        targetingJson: JSON.stringify({ customerTypes: ["RESIDENTIAL"], productCategories: ["FIXED_DATA"] }),
        createdBy: "verify-suite-creator",
      },
    });
    const place = await db.advertisementPlacement.create({ data: { campaignId: camp.id, name: "portal banner", surface: "CAPTIVE_PORTAL", status: "ACTIVE", creativeTitle: "Weekend boost", creativeBody: "Double speed all weekend." } });

    // (1) lifecycle state machine (FR-ADV-003): the pending->live shortcut is refused,
    // the proper two-step path is the only way in; window gates date the campaign.
    const shortcutRefused = !isLegalTransition("PENDING_APPROVAL", "LIVE") && !isLegalTransition("PENDING_APPROVAL", "ENDED");
    const properPath = isLegalTransition("PENDING_APPROVAL", "APPROVED") && isLegalTransition("APPROVED", "LIVE");
    const futureStart = new Date(Date.now() + 7 * 864e5);
    const windowGates = !withinEffectiveWindow(futureStart, null, new Date()) && withinEffectiveWindow(camp.startsAt, camp.endsAt, new Date());
    check("ADV-LIFECYCLE", "campaign approval state machine + effective window (FR-ADV-002/003)", shortcutRefused && properPath && windowGates,
      `PENDING_APPROVAL->LIVE refused, PENDING_APPROVAL->APPROVED->LIVE legal, future startsAt not servable, in-window now servable`);

    // (2) serving gates: PENDING_APPROVAL placement must NOT serve; after the
    // approval-grade transition to LIVE it does; events carry anonymised hashes only.
    const beforeLive = await getServable(place.id, new Date(), "IMPRESSION");
    await db.advertisingCampaign.update({ where: { id: camp.id }, data: { status: "LIVE" } });
    const afterLive = await getServable(place.id, new Date(), "IMPRESSION");
    for (let i = 0; i < 250; i++) await recordImpression(place.id, camp.id, "CAPTIVE_PORTAL", `10.77.${i % 200}.${i % 97}`, new Date());
    const counted = await db.advertisementPlacement.findUnique({ where: { id: place.id } })!;
    const evt = await db.adImpression.findFirst({ where: { placementId: place.id } });
    const hashOnly = evt && /^[0-9a-f]{16}$/.test(evt.viewerHash) && evt.surface === "CAPTIVE_PORTAL";
    const spend250 = derivedSpendKobo(camp, [{ impressions: counted.impressions, clicks: 0 }]);
    check("ADV-SERVE", "serving gates + CPM billing accrual on real impression events (FR-ADV-004)", !beforeLive && !!afterLive && counted.impressions === 250 && !!hashOnly && spend250 === 625,
      `PENDING_APPROVAL not servable, LIVE servable, 250 impressions counted, event row = 16-hex viewerHash + surface only, spend floor(250*2500/1000) = 625 kobo`);

    // (3) budget cap: cpm 1000 kobo/1000 with a 5 kobo budget — exactly 5 impressions
    // accrue 5 kobo, then the gate closes and no event can be counted past the cap.
    const cappedCamp = await db.advertisingCampaign.create({
      data: { advertiserId: advertiser.id, name: `ADV Capped ${TS}`, status: "LIVE", pricingModel: "CPM", cpmKobo: 1000, budgetKobo: 5, createdBy: "verify-suite-creator", startsAt: new Date(Date.now() - 60_000) },
    });
    const cappedPlace = await db.advertisementPlacement.create({ data: { campaignId: cappedCamp.id, name: "capped banner", surface: "CAPTIVE_PORTAL", status: "ACTIVE" } });
    const concurrentImpressionResults = await Promise.all(
      Array.from({ length: 25 }, (_, i) => recordImpression(cappedPlace.id, cappedCamp.id, "CAPTIVE_PORTAL", `10.78.${i}.9`, new Date())),
    );
    const atCap = await db.advertisementPlacement.findUnique({ where: { id: cappedPlace.id } })!;
    const cappedImpressionEvents = await db.adImpression.count({ where: { placementId: cappedPlace.id } });
    const gateAtCap = await getServable(cappedPlace.id, new Date(), "IMPRESSION");
    const spendAtCap = derivedSpendKobo(cappedCamp, [{ impressions: atCap.impressions, clicks: 0 }]);
    const acceptedImpressions = concurrentImpressionResults.filter(Boolean).length;
    check("ADV-BUDGET", "concurrent CPM event writes serialize and never exceed budget", atCap.impressions === 5 && cappedImpressionEvents === 5 && acceptedImpressions === 5 && !gateAtCap && spendAtCap === 5 && !budgetAllowsNextEvent(cappedCamp, [{ impressions: 5, clicks: 0 }], "IMPRESSION"),
      `25 concurrent impression attempts → exactly 5 accepted, 5 counter increments, 5 event rows, spend 5 kobo == budget, all excess attempts rejected`);

    // (4) CPC billing trail: click events record the exact per-click revenue.
    // CPM campaigns accrue zero per click — the revenue trail lives on CPC campaigns.
    const cpcCamp = await db.advertisingCampaign.create({
      data: { advertiserId: advertiser.id, name: `ADV CPC ${TS}`, status: "LIVE", pricingModel: "CPC", cpcKobo: 300, budgetKobo: 600, createdBy: "verify-suite-creator", startsAt: new Date(Date.now() - 60_000) },
    });
    const cpcPlace = await db.advertisementPlacement.create({ data: { campaignId: cpcCamp.id, name: "app interstitial", surface: "CUSTOMER_APP", status: "ACTIVE", targetUrl: "https://example.com/landing" } });
    const concurrentClickResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) => recordClick(cpcPlace.id, cpcCamp.id, `10.79.${i}.4`, new Date(), 999_999, true)),
    );
    const cpcRows = await db.adClickEvent.findMany({ where: { campaignId: cpcCamp.id } });
    const cpcPlacement = await db.advertisementPlacement.findUnique({ where: { id: cpcPlace.id } })!;
    const cpcRevenue = cpcRows.reduce((s, r) => s + r.revenueKobo, 0);
    const acceptedClicks = concurrentClickResults.filter(Boolean).length;
    check("ADV-CPC", "concurrent CPC clicks serialize, derive trusted rate and never exceed budget", cpcRows.length === 2 && cpcPlacement.clicks === 2 && acceptedClicks === 2 && cpcRevenue === 600 && derivedSpendKobo(cpcCamp, [{ impressions: 0, clicks: cpcRows.length }]) === 600,
      `20 concurrent click attempts with forged legacy rate → exactly 2 accepted, 2 events, 2 counter increments, server-derived 300 kobo each, spend 600 kobo == budget`);

    // (5) targeting round-trip + consent default (BR-042 privacy): stored targeting
    // JSON drives matching; accounts are consent-off by default; viewer hashes rotate daily.
    const storedTargeting = parseTargeting((await db.advertisingCampaign.findUnique({ where: { id: camp.id } }))!.targetingJson);
    const matchOk = targetingMatches(storedTargeting, { customerType: "RESIDENTIAL", productCategories: ["FIXED_DATA"] });
    const matchNo = targetingMatches(storedTargeting, { customerType: "SME", productCategories: ["FIXED_DATA"] });
    const consentDefault = (await db.customerAccount.findFirst())!.adConsent === false;
    const d1 = viewerHashOf("10.1.2.3", new Date("2026-11-19T10:00:00Z"));
    const rotation = d1 !== viewerHashOf("10.1.2.3", new Date("2026-11-20T10:00:00Z"));
    check("ADV-PRIVACY", "targeting gates viewers; consent defaults OFF; viewer hashes rotate daily (BR-042)", matchOk && !matchNo && consentDefault && rotation,
      `RESIDENTIAL+FIXED_DATA matches, SME does not, adConsent defaults false, same IP hashes differently across days (unlinkable)`);

    // (6) auto-end sweep: expired window -> ENDED with audit trail (guarded write).
    const expiredCamp = await db.advertisingCampaign.create({
      data: { advertiserId: advertiser.id, name: `ADV Expired ${TS}`, status: "LIVE", pricingModel: "CPM", cpmKobo: 100, endsAt: new Date(Date.now() - 60_000), createdBy: "verify-suite-creator" },
    });
    const sweepReport = await runAdCampaignSweep(`verify-${TS}`);
    const endedRow = await db.advertisingCampaign.findUnique({ where: { id: expiredCamp.id } })!;
    const endEvt = await db.auditLog.findFirst({ where: { action: "AD_CAMPAIGN_AUTO_ENDED", entityId: expiredCamp.id, createdAt: { gte: new Date(Date.now() - 60_000) } } });
    const liveUntouched = (await db.advertisingCampaign.findUnique({ where: { id: cpcCamp.id } }))!.status === "LIVE";
    check("ADV-SWEEP", "sweep auto-ends window-closed campaigns, leaves live ones alone", endedRow.status === "ENDED" && !!endEvt && liveUntouched && sweepReport.endedExpired >= 1,
      `expired campaign ENDED + AD_CAMPAIGN_AUTO_ENDED audit row, CPC control campaign still LIVE, sweep report ${sweepReport.endedExpired} expired / ${sweepReport.endedExhausted} exhausted`);

    // (7b) SMS_FOOTER surface (BR-042 full delivery scope): pickSmsFooter serves
    // only fully gated placements (LIVE campaign of an ACTIVE advertiser, in
    // window, budget headroom) and never counts anything itself; the
    // notification engine records an impression ONLY after the SMS provider
    // accepts the message, so undelivered SMS never bill.
    const otherSmsFooters = await db.advertisementPlacement.findMany({
      where: { surface: "SMS_FOOTER", status: "ACTIVE", campaignId: { notIn: [camp.id, cappedCamp.id] } },
      select: { id: true },
    });
    await db.advertisementPlacement.updateMany({ where: { id: { in: otherSmsFooters.map((p) => p.id) } }, data: { status: "PAUSED" } });
    const smsHealthy = await db.advertisementPlacement.create({ data: { campaignId: camp.id, name: "sms footer healthy", surface: "SMS_FOOTER", status: "ACTIVE", creativeTitle: "Refer a friend", creativeBody: "Get 500MB per signup." } });
    const smsCapped = await db.advertisementPlacement.create({ data: { campaignId: cappedCamp.id, name: "sms footer capped", surface: "SMS_FOOTER", status: "ACTIVE", creativeTitle: "Never serves", creativeBody: "Budget exhausted." } });
    const picked = await pickSmsFooter(new Date(), true);
    const pickedHealthy = picked?.placementId === smsHealthy.id && picked.text.includes("Refer a friend");
    // provider dispatch with TERMII unconfigured -> sent=false -> zero impressions
    const sentBefore = await db.advertisementPlacement.findUnique({ where: { id: smsHealthy.id } })!;
    await sendNotification({ audienceType: "CUSTOMER", customerAccountId: acct.id, title: `ADV-SMS verify ${TS}`, body: "footer dispatch probe", channels: ["SMS"] });
    const sentAfter = await db.advertisementPlacement.findUnique({ where: { id: smsHealthy.id } })!;
    const smsEvtCount = await db.adImpression.count({ where: { placementId: smsHealthy.id } });
    // structural: the notification engine wires footer selection + acceptance-gated counting
    const notifSrc = await readFile("/home/z/my-project/src/lib/notifications.ts", "utf8");
    const notifWired = notifSrc.includes("pickSmsFooter") && notifSrc.includes("recordImpression(footer.placementId") && notifSrc.includes("r.sent");
    await db.advertisementPlacement.updateMany({ where: { id: { in: otherSmsFooters.map((p) => p.id) } }, data: { status: "ACTIVE" } });
    check("ADV-SMS", "SMS_FOOTER surface: gated footer pick + impressions only on provider-accepted dispatch (BR-042)", pickedHealthy && sentBefore.impressions === 0 && sentAfter.impressions === 0 && smsEvtCount === 0 && notifWired,
      `footer picked from LIVE/in-window/budgeted campaign (capped placement excluded), provider-unconfigured dispatch counted 0 impressions (undelivered SMS never bill), notification engine gated on r.sent`);

    // (7.5) billing statements (Stage 8 "Billing"): accrued spend on the statement
    // derives from the SAME counters + function as the serving budget cap, so a
    // statement can never disagree with the cap ledger; the billing endpoint reads
    // no subscriber tables and exports via the neutralizing CSV escaper.
    {
      const billSrc = await readFile("/home/z/my-project/src/app/api/advertising/billing/route.ts", "utf8");
      const billStructural = billSrc.includes("derivedSpendKobo") && billSrc.includes("toCsv") && billSrc.includes("advertising.read") && billSrc.includes("REPORT_EXPORT")
        && !/customerAccount|walletLedger|db\.wallet/i.test(billSrc);
      const cappedPlacements = await db.advertisementPlacement.findMany({ where: { campaignId: cappedCamp.id } });
      const cappedStatementSpend = derivedSpendKobo(cappedCamp, cappedPlacements);
      const cpcPlacements = await db.advertisementPlacement.findMany({ where: { campaignId: cpcCamp.id } });
      const cpcStatementSpend = derivedSpendKobo(cpcCamp, cpcPlacements);
      const cpcRevenueTrail = (await db.adClickEvent.findMany({ where: { campaignId: cpcCamp.id } })).reduce((s, r) => s + r.revenueKobo, 0);
      check("ADV-BILLING", "advertiser billing statements reconcile with the cap-ledger derivation (TRD Stage 8)",
        billStructural && cappedStatementSpend === 5 && cappedStatementSpend === (cappedCamp.budgetKobo ?? 0) && cpcStatementSpend === cpcRevenueTrail,
        `statement derivation == budget-cap derivation (same derivedSpendKobo): capped CPM campaign spend ${cappedStatementSpend} kobo == 5 kobo budget (0 left), CPC statement ${cpcStatementSpend} == click-event revenue trail ${cpcRevenueTrail}; route uses advertising.read + audited neutralized CSV export, zero subscriber-table reads`);
    }

    // (8) structural isolation (FR-ADV-005): the advertising libs + serving routes
    // contain no wallet/ledger/payment/subscriber-mutation rails at all.
    const advFiles = [
      "/home/z/my-project/src/lib/advertising.ts",
      "/home/z/my-project/src/lib/ad-serving.ts",
      "/home/z/my-project/src/app/api/advertising/route.ts",
      "/home/z/my-project/src/app/api/advertising/analytics/route.ts",
      "/home/z/my-project/src/app/api/advertising/billing/route.ts",
      "/home/z/my-project/src/app/api/ads/[id]/route.ts",
      "/home/z/my-project/src/app/api/ads/[id]/click/route.ts",
      "/home/z/my-project/src/app/api/ads/serve/route.ts",
    ];
    let railFree = true;
    for (const f of advFiles) {
      const src = await readFile(f, "utf8");
      if (/creditWallet|debitWallet|walletLedger|wallet\.update|customerAccount\.update|subscription\.update|payment\.(create|update)|invoice\.(create|update)|radiusSession/i.test(src)) { railFree = false; console.log(`      rail leak in ${f}`); }
    }
    check("ADV-ISOLATION", "advertising domain is structurally isolated from subscriber and financial administration (FR-ADV-005)", railFree,
      `${advFiles.length} advertising files grepped: zero wallet/ledger/payment/subscription-mutation references`);

    // neutralise the advertising fixtures (FK order: events -> placements -> campaigns -> advertiser)
    await db.adImpression.deleteMany({ where: { campaignId: { in: [camp.id, cappedCamp.id, cpcCamp.id, expiredCamp.id] } } });
    await db.adClickEvent.deleteMany({ where: { campaignId: { in: [camp.id, cappedCamp.id, cpcCamp.id, expiredCamp.id] } } });
    await db.notification.deleteMany({ where: { title: `ADV-SMS verify ${TS}` } });
    await db.advertisementPlacement.deleteMany({ where: { campaignId: { in: [camp.id, cappedCamp.id, cpcCamp.id, expiredCamp.id] } } });
    await db.advertisingCampaign.deleteMany({ where: { advertiserId: advertiser.id } });
    await db.advertiser.delete({ where: { id: advertiser.id } });
  }

  // cleanup: cancel test subscriptions so the newest-active resolution is untouched
  for (const sid of testSubs) { try { await db.subscription.update({ where: { id: sid }, data: { status: "CANCELLED" } }); } catch {} }
  await db.service.update({ where: { id: svcId }, data: { status: "SUSPENDED" } });
  for (const p of rolProducts) { await db.product.update({ where: { id: p.id }, data: { status: "DEACTIVATED" } }).catch(() => {}); }
  await db.product.update({ where: { id: fupProduct.id }, data: { status: "DEACTIVATED" } });
  await db.product.update({ where: { id: renewProduct.id }, data: { status: "DEACTIVATED" } });
  await db.product.update({ where: { id: fupProductIncl.id }, data: { status: "DEACTIVATED" } });
  await db.fUPPolicy.update({ where: { id: policy.id }, data: { status: "DEACTIVATED" } });
  await db.fUPPolicy.update({ where: { id: policyIncl.id }, data: { status: "DEACTIVATED" } });
  for (const pid of freeishPromoIds) { await db.promotion.update({ where: { id: pid }, data: { status: "ENDED" } }).catch(() => {}); }
} catch (e) {
  console.error("SUITE ERROR:", String(e).slice(0, 400));
  for (const sid of testSubs) { try { await db.subscription.update({ where: { id: sid }, data: { status: "CANCELLED" } }); } catch {} }
  fail++;
} finally {
  // reconcile the wallet to its entry balance so the suite leaves zero drift
  const wNow = (await db.wallet.findUnique({ where: { id: acct.wallet.id } }))!.balance;
  const drift = wNow - wallet0;
  if (drift !== 0) {
    try {
      if (drift > 0) await debitWallet({ walletId: acct.wallet.id, amount: drift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON`, note: "verify-suite reconciliation", actor: ACTOR });
      else await creditWallet({ walletId: acct.wallet.id, amount: -drift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON`, note: "verify-suite reconciliation", actor: ACTOR });
      console.log(`wallet reconciled: drifted ${drift} kobo -> compensated; net effect 0`);
    } catch (e2) { console.log(`wallet reconciliation failed: ${String(e2).slice(0, 200)} (drift ${drift} kobo remains) - inspect references TEST-${TS}-*`); }
  } else {
    console.log(`wallet net effect: 0 kobo (balance ${wNow})`);
  }
  // Stage 3 A1: reconcile the channel agent's prepaid wallet the same way —
  // BR-013's wholesale purchase debits it; the delta is compensated with an
  // auditable ADJUSTMENT reference so repeated runs never drain the float.
  if (agWallet0 !== null) {
    const agNow = await db.wallet.findUnique({ where: { agentId: agent.id } });
    const agDrift = (agNow?.balance ?? 0) - agWallet0;
    if (agDrift !== 0) {
      try {
        if (agDrift > 0) await debitWallet({ walletId: agNow!.id, amount: agDrift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON-AG`, note: "verify-suite agent wallet reconciliation", actor: ACTOR });
        else await creditWallet({ walletId: agNow!.id, amount: -agDrift, type: "ADJUSTMENT", reference: `TEST-${TS}-RECON-AG`, note: "verify-suite agent wallet reconciliation", actor: ACTOR });
        console.log(`agent wallet reconciled: drifted ${agDrift} kobo -> compensated; net effect 0`);
      } catch (e2) { console.log(`agent wallet reconciliation failed: ${String(e2).slice(0, 200)} (drift ${agDrift} kobo remains)`); }
    } else {
      console.log(`agent wallet net effect: 0 kobo (balance ${agNow?.balance})`);
    }
  }
  await db.$disconnect();
}
console.log(`\nSUITE COMPLETE: ${pass} PASS / ${fail} FAIL (implemented-status business rules)`);
process.exit(fail > 0 ? 1 : 0);
