// Voucher engine — FR-VCH-001..014, FR-AGT-001..008, SRS 6.2 lifecycle
// States: GENERATED | AVAILABLE | RESERVED | PURCHASED | ASSIGNED | SOLD | REDEEMED | EXPIRED | CANCELLED | REVOKED
// BR-012: agents purchase wholesale inventory before resale
// BR-013: voucher ownership traceable  BR-014: sale ≠ redemption  BR-015: single redemption
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { randomBytes } from "node:crypto";
import { purchaseSubscription } from "@/lib/subscription";
import { debitWalletInTx, WalletError } from "@/lib/wallet";
import { getNumberSetting } from "@/lib/settings";
import { lagosMonthKey } from "@/lib/usage-monthly";
import type { SessionUser } from "@/lib/auth";

export class VoucherError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function generateCode(): string {
  const seg = () => randomBytes(3).toString("hex").toUpperCase().slice(0, 4);
  return `HFXV-${seg()}-${seg()}-${seg()}`;
}

/**
 * Wholesale purchase options projection (BR-012 / TRD 8.4 eligibility).
 *
 * The general /api/products catalogue deliberately hides wholesale prices from
 * AGENT callers (adversarial sweep — agents browse retail storefront data only),
 * so the purchase dialog can no longer derive its option list from that catalogue:
 * filtering it by wholesale price silently yielded an empty "Select product"
 * list for every agent. The wholesale rail therefore gets this dedicated,
 * pure projection: exactly the plans agentPurchase() would accept — ACTIVE
 * plans carrying a positive wholesale price (the runtime gate is
 * `!product.wholesalePrice`, so zero is not purchasable either) — mapped to
 * the naira units the UI expects.
 */
export function purchaseOptions(products: {
  id: string; code: string; name: string; category: string;
  retailPrice: number; wholesalePrice: number | null;
  minRetailPrice: number | null; maxRetailPrice: number | null;
}[]) {
  return products
    .filter((p) => p.wholesalePrice !== null && p.wholesalePrice > 0)
    .map((p) => ({
      id: p.id, code: p.code, name: p.name, category: p.category,
      wholesaleNaira: p.wholesalePrice! / 100,
      retailNaira: p.retailPrice / 100,
      minRetailNaira: p.minRetailPrice != null ? p.minRetailPrice / 100 : null,
      maxRetailNaira: p.maxRetailPrice != null ? p.maxRetailPrice / 100 : null,
    }));
}

/** FR-VCH-001/002: generate a batch of unpredictable codes linked to a product.
 *  FR-VCH-011: every code carries an expiry date — batch-overridable validity days,
 *  defaulting to the voucher_validity_days setting (BRD open decision #4 default). */
export async function generateBatch(opts: {
  productId: string;
  quantity: number;
  note?: string;
  actor: SessionUser;
  validityDays?: number;
}): Promise<{ batchId: string; batchCode: string; codes: string[]; expiresAt: Date }> {
  const product = await db.product.findUnique({ where: { id: opts.productId } });
  if (!product) throw new VoucherError("PRODUCT_NOT_FOUND", "Product not found", 404);
  if (product.wholesalePrice === null) {
    throw new VoucherError("NOT_WHOLESALE_ELIGIBLE", "Product has no wholesale price — not voucher-eligible");
  }
  if (!Number.isInteger(opts.quantity) || opts.quantity < 1 || opts.quantity > 1000) {
    throw new VoucherError("INVALID_QUANTITY", "Quantity must be a whole number between 1 and 1000");
  }
  const validityDays = opts.validityDays && Number.isFinite(opts.validityDays) && opts.validityDays >= 1
    ? Math.floor(opts.validityDays)
    : await getNumberSetting("voucher_validity_days", 365);
  const expiresAt = new Date(Date.now() + validityDays * 864e5);
  const seq = await db.voucherBatch.count() + 1;
  const batchCode = `VB-${new Date().getFullYear()}-${String(seq).padStart(3, "0")}`;
  const batch = await db.voucherBatch.create({
    data: { batchCode, productId: opts.productId, quantity: opts.quantity, note: opts.note, createdBy: opts.actor.name },
  });
  const codes: string[] = [];
  for (let i = 0; i < opts.quantity; i++) {
    const v = await db.voucher.create({
      data: {
        code: generateCode(), batchId: batch.id, productId: opts.productId,
        status: "AVAILABLE", wholesaleCost: product.wholesalePrice!, retailPrice: product.retailPrice,
        expiresAt,
      },
    });
    codes.push(v.code);
    await db.voucherTransaction.create({ data: { voucherId: v.id, type: "GENERATED", actor: opts.actor.name, note: `Batch ${batchCode} — valid ${validityDays}d (FR-VCH-011)` } });
  }
  await audit({ actor: opts.actor, action: "VOUCHER_BATCH_GENERATE", entityType: "VoucherBatch", entityId: batch.id, after: { batchCode, quantity: opts.quantity, product: product.code, expiresAt: expiresAt.toISOString().slice(0, 10) } });
  return { batchId: batch.id, batchCode, codes, expiresAt };
}

/**
 * FR-VCH-005/006/007 + BR-012: agent wholesale purchase — atomic, FUNDED ownership transfer.
 *
 * Stage 3 go-live (review theme A decision 1): the purchase debits the agent's
 * prepaid wallet (append-only AGENT_STOCK ledger row) in the SAME transaction
 * that transfers inventory — no credit terms in v1 (TRD 8.4 "financially
 * consistent transaction": validates agent status, product eligibility,
 * quantity, available central inventory, wholesale price and available
 * funding; records inventory ownership, cost snapshot and financial entries).
 *
 * Race hardening for real trade:
 *   - FR-AGT-007 monthly limit uses an optimistic guarded increment — two
 *     concurrent purchases cannot both pass a near-limit check (no lost update).
 *   - FR-WAL-007/008: guarded wallet debit rejects insufficient funds.
 *   - FR-VCH-007: status-guarded stock claims — two concurrent purchases can
 *     never transfer the same central voucher; any clash aborts the whole
 *     transaction (money, accumulator and claims revert together).
 */
export async function agentPurchase(opts: {
  agentId: string;
  productId: string;
  quantity: number;
  actor?: SessionUser | null;
  correlationId?: string;
}): Promise<{ transferred: number; totalCost: number; remainingLimit: number; walletBalanceAfter: number; codes: string[] }> {
  const correlation = opts.correlationId ?? newCorrelationId("vch");
  // One ledger row per purchase (single financial event), unique reference
  // dedupe-safe by construction (FR-WAL-005).
  const reference = `AGS-${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString("hex").toUpperCase()}`;
  const result = await db.$transaction(async (tx) => {
    const [agent, product] = await Promise.all([
      tx.agent.findUnique({ where: { id: opts.agentId } }),
      tx.product.findUnique({ where: { id: opts.productId } }),
    ]);
    if (!agent) throw new VoucherError("AGENT_NOT_FOUND", "Agent not found", 404);
    if (agent.status !== "ACTIVE") throw new VoucherError("AGENT_INACTIVE", `Agent status is ${agent.status} — purchases blocked`);
    // Serialize the purchase with a concurrent suspension. This guarded write
    // holds the agent row lock until the stock+wallet transaction commits; if
    // suspension wins first, the conditional claim returns zero.
    const activeClaim = await tx.agent.updateMany({
      where: { id: agent.id, status: "ACTIVE" },
      data: { updatedAt: new Date() },
    });
    if (activeClaim.count !== 1) throw new VoucherError("AGENT_INACTIVE", "Agent was suspended while the purchase was being prepared");
    if (!product) throw new VoucherError("PRODUCT_NOT_FOUND", "Product not found", 404);
    if (!product.wholesalePrice) throw new VoucherError("NOT_WHOLESALE_ELIGIBLE", "Product has no wholesale price");
    // TRD 8.4 product eligibility: wholesale stock only moves for ACTIVE products
    if (product.status !== "ACTIVE") throw new VoucherError("PRODUCT_INACTIVE", `Product is ${product.status} — not purchasable`);
    if (!Number.isInteger(opts.quantity) || opts.quantity < 1 || opts.quantity > 1000) {
      throw new VoucherError("INVALID_QUANTITY", "Quantity must be a whole number between 1 and 1000");
    }

    // FR-AGT-007 monthly window: the spend counter resets when the month rolls
    // over. The window is a LAGOS month (fixed UTC+1 — lagosMonthKey), the same
    // key every agent report, the finance §6.6 reconciliation and the payout
    // periodKey default use, so the boundary can never disagree between the
    // purchase guard that WRITES spendMonth and the readers that judge it
    // (the old UTC key put a 00:30 Lagos purchase on the wrong month's window).
    const currentMonth = lagosMonthKey(new Date());
    const effectiveSpend = agent.spendMonth === currentMonth ? agent.monthlySpendKobo : 0;

    const totalCost = product.wholesalePrice * opts.quantity;
    const projectedMonthly = effectiveSpend + totalCost;
    if (projectedMonthly > agent.purchaseLimitKobo) {
      throw new VoucherError("LIMIT_EXCEEDED", `Purchase exceeds agent monthly limit. Projected ₦${(projectedMonthly / 100).toLocaleString()} vs limit ₦${(agent.purchaseLimitKobo / 100).toLocaleString()} (FR-AGT-007)`);
    }

    // Optimistic guarded increment on the limit accumulator (FR-AGT-007): the
    // where-clause pins the spend value this decision was made on, so a second
    // concurrent purchase racing through the same window fails here instead of
    // silently overwriting the accumulator and bypassing the limit.
    const spendGuard = await tx.agent.updateMany({
      where: agent.spendMonth === currentMonth
        ? { id: agent.id, monthlySpendKobo: agent.monthlySpendKobo, spendMonth: currentMonth }
        : { id: agent.id, monthlySpendKobo: agent.monthlySpendKobo },
      data: { monthlySpendKobo: projectedMonthly, spendMonth: currentMonth },
    });
    if (spendGuard.count === 0) {
      throw new VoucherError("CONCURRENT_LIMIT_UPDATE", "Agent spend ledger was updated concurrently — retry the purchase (FR-AGT-007 guarded increment)");
    }

    // Stage 3 A1 prepaid funding (review theme A decision 1): the wallet debit
    // commits in THIS transaction — inventory never moves without money.
    let wallet = await tx.wallet.findUnique({ where: { agentId: agent.id } });
    if (!wallet) wallet = await tx.wallet.create({ data: { agentId: agent.id } });
    try {
      await debitWalletInTx(tx, {
        walletId: wallet.id, amount: totalCost, type: "AGENT_STOCK", reference,
        note: `Wholesale ${opts.quantity} x ${product.code} @ ₦${(product.wholesalePrice / 100).toFixed(0)}`,
      });
    } catch (err) {
      if (err instanceof WalletError) throw new VoucherError(err.code, err.message);
      throw err;
    }

    // Atomic transfer: claim up to N available vouchers owned by central inventory
    const available = await tx.voucher.findMany({
      where: { productId: opts.productId, status: "AVAILABLE", ownerAgentId: null },
      take: opts.quantity,
      orderBy: { createdAt: "asc" },
    });
    if (available.length < opts.quantity) {
      throw new VoucherError("INSUFFICIENT_STOCK", `Central inventory has only ${available.length} of ${opts.quantity} requested (FR-VCH-007 atomic — nothing transferred)`);
    }
    const codes: string[] = [];
    for (const v of available) {
      // State-guarded claim: the update only lands while the voucher is still
      // central AVAILABLE stock. A concurrent buyer's claims are therefore
      // impossible; a lost race aborts the transaction and reverts the debit.
      const claimed = await tx.voucher.updateMany({
        where: { id: v.id, status: "AVAILABLE", ownerAgentId: null },
        data: { status: "PURCHASED", ownerAgentId: opts.agentId, wholesaleCost: product.wholesalePrice },
      });
      if (claimed.count === 0) {
        throw new VoucherError("CONCURRENT_CLAIM", "Central stock was claimed concurrently — transaction aborted, nothing transferred (FR-VCH-007 atomic)");
      }
      await tx.voucherTransaction.create({
        data: { voucherId: v.id, type: "PURCHASED_BY_AGENT", actor: opts.actor?.name ?? agent.contactName, agentId: opts.agentId, note: `Wholesale @ ₦${(product.wholesalePrice / 100).toFixed(0)} — ledger ${reference}` },
      });
      codes.push(v.code);
    }
    // Upsert aggregate inventory row (P2002-safe: a same-agent+product race
    // falls back to the update branch — per-unit costs live on the vouchers).
    const inv = await tx.agentInventory.findUnique({ where: { agentId_productId: { agentId: opts.agentId, productId: opts.productId } } });
    if (inv) {
      await tx.agentInventory.update({ where: { id: inv.id }, data: { quantity: inv.quantity + opts.quantity, wholesaleCostSnapshot: product.wholesalePrice } });
    } else {
      try {
        await tx.agentInventory.create({ data: { agentId: opts.agentId, productId: opts.productId, quantity: opts.quantity, wholesaleCostSnapshot: product.wholesalePrice } });
      } catch (err) {
        if ((err as { code?: string })?.code !== "P2002") throw err;
        const raced = await tx.agentInventory.findUnique({ where: { agentId_productId: { agentId: opts.agentId, productId: opts.productId } } });
        if (!raced) throw err;
        await tx.agentInventory.update({ where: { id: raced.id }, data: { quantity: raced.quantity + opts.quantity, wholesaleCostSnapshot: product.wholesalePrice } });
      }
    }
    const walletAfter = await tx.wallet.findUnique({ where: { id: wallet.id } });
    return { transferred: available.length, totalCost, remainingLimit: agent.purchaseLimitKobo - projectedMonthly, agentName: agent.businessName, codes, walletBalanceAfter: walletAfter!.balance };
  });

  await audit({
    actor: opts.actor ?? null, action: "VOUCHER_AGENT_PURCHASE", entityType: "Agent", entityId: opts.agentId,
    after: { quantity: opts.quantity, totalCost: result.totalCost, reference, correlationId: correlation },
  });
  return { transferred: result.transferred, totalCost: result.totalCost, remainingLimit: result.remainingLimit, walletBalanceAfter: result.walletBalanceAfter, codes: result.codes };
}

/**
 * BR-014/BR-015 + FR-VCH-009/010: agent sells a voucher to a walk-in customer.
 * Distinct from redemption — the code is marked SOLD and recorded against the buying account.
 *
 * Selection modes (in priority order):
 *   1. `voucherId` / `voucherCode` — a specific unit (staff manual entry reading a
 *      printed code). Quantity is always 1 in this mode.
 *   2. `productId` + `quantity` — retail mode: claim the requested number of units
 *      of ONE product, oldest first (FR-VCH-009 FIFO within the product).
 *   3. nothing — oldest units across the agent's whole stock.
 *
 * Stage 3 A2 retail pricing (review theme A decision 2): `salePriceKobo` lets
 * the agent set his own price, bounded server-side by the product's
 * min/maxRetailPrice when the administrator set bounds. The chosen price is
 * snapshotted onto the voucher at commit (reports read the snapshot, so margin
 * history never shifts when bounds change later). Omitted price = the snapshot
 * retail from generation. An override requires a single-product sale — mode 3
 * (across-stock) must not mix prices, so it rejects overrides.
 *
 * Security model (code masking): list/inventory APIs only ever return masked
 * codes, so no UI surface needs a full code to sell. The ONLY response that
 * carries full codes is this sale itself — they are handed to the buyer here
 * (print / copy / email / WhatsApp) and masked everywhere else.
 */
export async function agentSellVoucher(opts: {
  agentId: string;
  voucherId?: string;
  voucherCode?: string;
  productId?: string;
  quantity?: number;
  buyerAccountId?: string;
  salePriceKobo?: number;
  actor?: SessionUser | null;
}): Promise<{
  sold: string[];
  totalRetail: number;
  items: { code: string; product: string; retailNaira: number }[];
  agentName: string;
  buyerName: string | null;
}> {
  const agent = await db.agent.findUnique({ where: { id: opts.agentId } });
  if (!agent) throw new VoucherError("AGENT_NOT_FOUND", "Agent not found", 404);
  // FR-AGT-003 (parity with agentPurchase): suspension blocks the sell rail
  // too — the old code only guarded purchases, so a suspended agency could
  // keep dispensing full codes from held stock. Redemption of ALREADY-sold
  // codes stays open: the customer's money already changed hands.
  if (agent.status !== "ACTIVE") {
    throw new VoucherError("AGENT_INACTIVE", `Agency account is ${agent.status.toLowerCase()} — sales are blocked (FR-AGT-003)`);
  }
  // A specific unit is exactly one voucher, whatever quantity the caller sent.
  const qty = opts.voucherId || opts.voucherCode ? 1 : (opts.quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 1000) throw new VoucherError("INVALID_QUANTITY", "Quantity must be a whole number between 1 and 1000");
  // Stage 3 A2: custom sale price — validated against the product bounds inside
  // the transaction (bounds could change between read and commit).
  const hasOverride = opts.salePriceKobo !== undefined && opts.salePriceKobo !== null;
  if (hasOverride) {
    if (!Number.isInteger(opts.salePriceKobo) || (opts.salePriceKobo ?? 0) <= 0) {
      throw new VoucherError("INVALID_PRICE", "Sale price must be a positive whole number of kobo");
    }
    if (!opts.productId && !opts.voucherId && !opts.voucherCode) {
      throw new VoucherError("INVALID_PRICE", "A custom sale price requires a specific product or unit — across-stock sales use the snapshot retail price");
    }
  }
  let buyerName: string | null = null;
  if (opts.buyerAccountId) {
    const account = await db.customerAccount.findUnique({
      where: { id: opts.buyerAccountId },
      include: { customer: { select: { name: true } } },
    });
    if (!account) throw new VoucherError("BUYER_NOT_FOUND", "Buyer account not found", 404);
    buyerName = account.customer.name;
  }
  // The whole sale runs in ONE transaction with GUARDED claims (updateMany on the
  // PURCHASED state). The previous read-then-write let two concurrent sales claim
  // the same units and hand identical codes to two different buyers.
  const sale = await db.$transaction(async (tx) => {
    // Match the suspension transaction's agent-row write. A sale that acquires
    // this guarded claim commits before suspension; if suspension commits
    // first, the claim fails and no voucher can be handed out afterward.
    const activeClaim = await tx.agent.updateMany({
      where: { id: opts.agentId, status: "ACTIVE" },
      data: { updatedAt: new Date() },
    });
    if (activeClaim.count !== 1) {
      throw new VoucherError("AGENT_INACTIVE", "Agency was suspended while the sale was being prepared");
    }
    const claimable = await tx.voucher.findMany({
      where: {
        ownerAgentId: opts.agentId, status: "PURCHASED",
        ...(opts.voucherId ? { id: opts.voucherId }
          : opts.voucherCode ? { code: opts.voucherCode }
          : opts.productId ? { productId: opts.productId }
          : {}),
      },
      take: qty,
      orderBy: { createdAt: "asc" },
      include: { product: { select: { name: true, minRetailPrice: true, maxRetailPrice: true } } },
    });
    if (claimable.length < qty) {
      throw new VoucherError("NO_STOCK", opts.productId
        ? "Not enough unsold stock of that product — lower the quantity"
        : "Agent has no unsold stock matching that request");
    }
    // Stage 3 A2 bounds enforcement (server-side, inside the commit transaction):
    // the override must sit within the product's [min, max] window when the
    // administrator configured one; otherwise the snapshot retail stands.
    let priceKobo: number | undefined;
    if (hasOverride) {
      const mixed = new Set(claimable.map((v) => v.productId));
      if (mixed.size > 1) throw new VoucherError("INVALID_PRICE", "Custom price requires a single-product sale");
      const p = claimable[0]!.product;
      const price = opts.salePriceKobo!;
      if (p.minRetailPrice !== null && price < p.minRetailPrice) {
        throw new VoucherError("PRICE_BELOW_FLOOR", `Sale price ₦${(price / 100).toFixed(2)} is below the product floor ₦${(p.minRetailPrice / 100).toFixed(2)} (review theme A decision 2)`);
      }
      if (p.maxRetailPrice !== null && price > p.maxRetailPrice) {
        throw new VoucherError("PRICE_ABOVE_CEILING", `Sale price ₦${(price / 100).toFixed(2)} is above the product ceiling ₦${(p.maxRetailPrice / 100).toFixed(2)} (review theme A decision 2)`);
      }
      priceKobo = price;
    }
    const sold: string[] = [];
    const items: { code: string; product: string; retailNaira: number }[] = [];
    let totalRetail = 0;
    for (const v of claimable) {
      const claimed = await tx.voucher.updateMany({ where: { id: v.id, status: "PURCHASED" }, data: { status: "SOLD", soldAt: new Date(), soldToAccount: opts.buyerAccountId ?? null, ...(priceKobo !== undefined ? { retailPrice: priceKobo } : {}) } });
      if (claimed.count === 0) throw new VoucherError("NO_STOCK", "Stock was sold concurrently — nothing transferred");
      await tx.voucherTransaction.create({ data: { voucherId: v.id, type: "SOLD_TO_CUSTOMER", actor: opts.actor?.name ?? agent.contactName, agentId: opts.agentId, note: `${opts.buyerAccountId ? `Sold to account ${opts.buyerAccountId}` : "Walk-in sale"}${priceKobo !== undefined ? ` @ override ₦${(priceKobo / 100).toFixed(2)}` : ""}` } });
      const inv = await tx.agentInventory.findUnique({ where: { agentId_productId: { agentId: opts.agentId, productId: v.productId } } });
      if (inv) await tx.agentInventory.update({ where: { id: inv.id }, data: { quantity: Math.max(0, inv.quantity - 1), quantitySold: inv.quantitySold + 1 } });
      sold.push(v.code);
      // Effective price = the A2 override when set (the claim above snapshotted it
      // onto the voucher), else the generation-time retail snapshot.
      const effPrice = priceKobo ?? v.retailPrice;
      items.push({ code: v.code, product: v.product.name, retailNaira: effPrice / 100 });
      totalRetail += effPrice;
    }
    return { sold, items, totalRetail };
  });
  await audit({ actor: opts.actor ?? null, action: "VOUCHER_SOLD", entityType: "Agent", entityId: opts.agentId, after: { soldCount: sale.sold.length, totalRetail: sale.totalRetail, buyerName } });
  return { sold: sale.sold, totalRetail: sale.totalRetail, items: sale.items, agentName: agent.businessName, buyerName };
}

/**
 * FR-VCH-010 + BR-015: redeem a voucher code — single redemption enforced atomically.
 * Creates an ACTIVE subscription for the target service (or the walk-in customer's service).
 */
export async function redeemVoucher(opts: {
  code: string;
  serviceId: string;
  actor?: SessionUser | null;
  correlationId?: string;
}): Promise<{ subscriptionId: string; reference: string; product: string; expiresAt: Date | null }> {
  const correlation = opts.correlationId ?? newCorrelationId("vrd");
  // FR-VCH-011: expiry gate runs BEFORE the claim transaction so the EXPIRED
  // transition commits even though the redemption attempt itself aborts.
  const pre = await db.voucher.findUnique({ where: { code: opts.code } });
  if (!pre) throw new VoucherError("CODE_NOT_FOUND", "Voucher code not found", 404);
  if (["REDEEMED", "CANCELLED", "REVOKED", "EXPIRED"].includes(pre.status)) {
    throw new VoucherError("ALREADY_USED", `Voucher is ${pre.status.toLowerCase()} and cannot be redeemed again (BR-015)`);
  }
  if (pre.expiresAt && pre.expiresAt < new Date()) {
    const done = await db.voucher.updateMany({
      where: { id: pre.id, status: { in: ["PURCHASED", "SOLD", "ASSIGNED"] } },
      data: { status: "EXPIRED" },
    });
    if (done.count > 0) {
      await db.voucherTransaction.create({ data: { voucherId: pre.id, type: "EXPIRED", actor: opts.actor?.name ?? "customer", note: `Expired ${pre.expiresAt.toISOString().slice(0, 10)} — redemption blocked (FR-VCH-011)` } });
    }
    throw new VoucherError("EXPIRED_CODE", `Voucher expired on ${pre.expiresAt.toISOString().slice(0, 10)} and cannot be redeemed`);
  }
  const sub = await db.$transaction(async (tx) => {
    const voucher = await tx.voucher.findUnique({ where: { code: opts.code } });
    if (!voucher) throw new VoucherError("CODE_NOT_FOUND", "Voucher code not found", 404);
    if (["REDEEMED", "CANCELLED", "REVOKED", "EXPIRED"].includes(voucher.status)) {
      throw new VoucherError("ALREADY_USED", `Voucher is ${voucher.status.toLowerCase()} and cannot be redeemed again (BR-015)`);
    }
    if (["AVAILABLE", "RESERVED", "GENERATED"].includes(voucher.status)) {
      throw new VoucherError("NOT_SOLD", "Voucher is still in central inventory and must be purchased/sold before redemption (BR-012)");
    }
    const claimed = await tx.voucher.updateMany({ where: { id: voucher.id, status: { in: ["PURCHASED", "SOLD", "ASSIGNED"] } }, data: { status: "REDEEMED", redeemedAt: new Date() } });
    if (claimed.count === 0) throw new VoucherError("CONCURRENT_REDEMPTION", "Voucher was redeemed concurrently — only one redemption permitted");
    await tx.voucherTransaction.create({ data: { voucherId: voucher.id, type: "REDEEMED", actor: opts.actor?.name ?? "customer", note: `Service ${opts.serviceId}` } });
    return voucher;
  });

  const result = await purchaseSubscription({
    serviceId: opts.serviceId,
    productId: sub.productId,
    activationMode: "NOW",
    source: "VOUCHER",
    actor: opts.actor,
    correlationId: correlation,
  }).catch(async (err) => {
    // The claim committed REDEEMED before the purchase — if the purchase fails the
    // subscriber would lose a paid code. Compensate: revert to SOLD so it can be
    // redeemed again (concurrent-redemption protection still held for the attempt).
    await db.voucher.updateMany({ where: { id: sub.id, status: "REDEEMED" }, data: { status: "SOLD" } }).catch(() => { });
    await db.voucherTransaction.create({ data: { voucherId: sub.id, type: "REDEEM_FAILED", actor: opts.actor?.name ?? "customer", note: `Redemption aborted — purchase failed: ${err instanceof Error ? err.message.slice(0, 120) : "unknown"}; code returned to sold stock` } }).catch(() => { });
    throw err;
  });
  // Bind the anonymous walk-in bonus to the actual subscription that redeems
  // the purchased voucher. The payment row is also the serialization boundary
  // with refund reservation: whichever transaction wins determines whether
  // this redemption can activate or must be compensated.
  const finalization = await db.$transaction(async (tx) => {
    const sale = await tx.voucherTransaction.findFirst({
      where: { voucherId: sub.id, type: "SOLD_TO_CUSTOMER", note: { contains: "Portal purchase #" } },
      orderBy: { createdAt: "desc" },
      select: { note: true },
    });
    const ref = sale?.note?.match(/Portal purchase #(PAY-[0-9]{6})#/)?.[1];
    if (!ref) {
      await tx.subscription.update({ where: { id: result.subscriptionId }, data: { voucherId: sub.id } });
      return { blocked: false };
    }

    const payment = await tx.payment.findUnique({
      where: { reference: ref },
      select: { id: true, status: true, refundedAmount: true, refundReservedAmount: true },
    });
    const paymentClaim = payment ? await tx.payment.updateMany({
      where: { id: payment.id, status: "SUCCESSFUL", refundedAmount: 0, refundReservedAmount: 0 },
      data: { updatedAt: new Date() },
    }) : { count: 0 };
    const blockingRefund = payment ? await tx.refund.findFirst({
      where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } },
      orderBy: { createdAt: "desc" },
      select: { reference: true, status: true },
    }) : null;
    if (!payment || paymentClaim.count !== 1 || blockingRefund) {
      const confirmed = !payment || payment.status !== "SUCCESSFUL" || payment.refundedAmount > 0 || blockingRefund?.status === "CONFIRMED";
      const currentVoucher = await tx.voucher.findUnique({ where: { id: sub.id }, select: { status: true } });
      if (currentVoucher?.status === "REDEEMED") {
        const nextVoucherStatus = confirmed ? "REVOKED" : "SOLD";
        const changed = await tx.voucher.updateMany({
          where: { id: sub.id, status: "REDEEMED" }, data: { status: nextVoucherStatus },
        });
        if (changed.count === 1) {
          await tx.voucherTransaction.create({
            data: {
              voucherId: sub.id, type: confirmed ? "REVOKED" : "REDEEM_FAILED",
              actor: "refund-guard",
              note: confirmed
                ? `Payment ${ref} was refunded before voucher redemption completed; voucher retired`
                : `Payment ${ref} is under refund review; redemption rolled back to SOLD pending reconciliation`,
            },
          });
        }
      }
      const currentSubscription = await tx.subscription.findUnique({
        where: { id: result.subscriptionId }, select: { status: true },
      });
      if (currentSubscription && !["CANCELLED", "EXPIRED", "FAILED"].includes(currentSubscription.status)) {
        const cancelled = await tx.subscription.updateMany({
          where: { id: result.subscriptionId, status: { notIn: ["CANCELLED", "EXPIRED", "FAILED"] } },
          data: { status: "CANCELLED", autoRenew: false },
        });
        if (cancelled.count === 1) {
          await tx.subscriptionEvent.create({
            data: {
              subscriptionId: result.subscriptionId, event: "CANCELLED",
              fromStatus: currentSubscription.status, toStatus: "CANCELLED",
              actor: "refund-guard", note: `Voucher ${ref} redemption blocked by refund state`,
              correlationId: correlation,
            },
          });
        }
      }
      const credentials = await tx.hotspotReconnectCredential.findMany({
        where: { subscriptionId: result.subscriptionId, revokedAt: null },
        select: { username: true, nasDeviceId: true },
      });
      await tx.hotspotReconnectCredential.updateMany({
        where: { subscriptionId: result.subscriptionId, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: `Voucher ${ref} redemption blocked by refund state` },
      });
      const sessions = await tx.radiusSession.findMany({
        where: { subscriptionId: result.subscriptionId, status: { in: ["ACTIVE", "STALE"] } },
        select: { id: true, username: true, nasDeviceId: true, acctSessionId: true },
      });
      const sourceReference = blockingRefund?.reference ?? ref;
      for (const session of sessions) {
        const idempotencyKey = `REFUND:${sourceReference}:SESSION:${session.id}`.slice(0, 190);
        await tx.hotspotDisconnectJob.upsert({
          where: { idempotencyKey },
          create: {
            idempotencyKey, subscriptionId: result.subscriptionId,
            nasDeviceId: session.nasDeviceId ?? credentials.find((item) => item.username === session.username)?.nasDeviceId ?? null,
            username: session.username, acctSessionId: session.acctSessionId,
            sourceReference, status: "PENDING",
          },
          update: {},
        });
      }
      return { blocked: true, confirmed, reference: ref };
    }

    await tx.subscription.update({ where: { id: result.subscriptionId }, data: { voucherId: sub.id } });
    const redemption = await tx.promoRedemption.findFirst({
      where: { paymentId: payment.id, status: "CONFIRMED" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!redemption) return { blocked: false };
    const grantKey = `WALKIN:${redemption.id}`;
    const entitlement = await tx.promotionalEntitlement.findUnique({ where: { grantKey } });
    if (!entitlement || entitlement.status !== "ACTIVE" || entitlement.subscriptionId) return { blocked: false };
    const targetAccount = await tx.subscription.findUniqueOrThrow({
      where: { id: result.subscriptionId }, select: { customerAccountId: true },
    });
    const attached = await tx.promotionalEntitlement.updateMany({
      where: { id: entitlement.id, grantKey, subscriptionId: null, status: "ACTIVE" },
      data: { customerAccountId: targetAccount.customerAccountId, subscriptionId: result.subscriptionId },
    });
    if (attached.count === 1 && entitlement.entitlementType === "DATA" && entitlement.dataMbGranted > 0) {
      await tx.subscription.update({
        where: { id: result.subscriptionId },
        data: { promoDataMb: { increment: entitlement.dataMbGranted } },
      });
      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: result.subscriptionId, event: "PROMO_GRANTED", toStatus: "ACTIVE",
          actor: "WALKIN_PROMO", note: `Voucher ${ref}: +${entitlement.dataMbGranted}MB promotional data`,
          correlationId: correlation,
        },
      });
    }
    return { blocked: false };
  });
  if (finalization.blocked) {
    throw new VoucherError(
      "VOUCHER_REFUND_BLOCKED",
      ("confirmed" in finalization && finalization.confirmed)
        ? "This voucher purchase was refunded and cannot activate service."
        : "This voucher purchase is under refund review. Service activation is temporarily blocked; retry after reconciliation.",
      409,
    );
  }
  const created = await db.subscription.findUnique({ where: { id: result.subscriptionId }, include: { product: true } });
  await audit({ actor: opts.actor ?? null, action: "VOUCHER_REDEEM", entityType: "Voucher", entityId: sub.id, after: { subscription: result.reference }, correlationId: correlation });
  return { subscriptionId: result.subscriptionId, reference: result.reference, product: created?.product.name ?? "", expiresAt: created?.expiryTime ?? null };
}
