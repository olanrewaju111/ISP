// Real captive portal ONLINE PURCHASE core — the "buy a plan with your card"
// half of the portal (companion to voucher connect in src/lib/hotspot.ts).
//
// Why: FR-VCH/BR-012 sell codes through agents; a real walk-in visitor often has
// no code and no agent nearby. This rail lets the visitor pay the RETAIL price
// online (Flutterwave hosted checkout, labelled simulation in the lab) and the
// platform itself becomes the seller: on VERIFIED settlement one unit of central
// stock of the paid plan is marked SOLD to the walk-in account with the payment
// reference as proof (the same lifecycle state an agent sale produces), so the
// ordinary redeem/connect path — and therefore the RADIUS rail — stays untouched.
//
// Money discipline (FR-PAY-001..008): the price is SERVER-authoritative
// (product.retailPrice — the visitor never submits an amount); settlement happens
// only in settlePayment after adapter-verified money; activation is idempotent
// (crash between credit and sell self-heals on the next status poll).
//
// Code-disclosure discipline: payment references are sequential and guessable,
// so the full voucher code is only ever returned to a caller holding the 128-bit
// purchase token minted at initiation and stored as the payment's FR-PAY-004
// idempotency key ("portal-<token>") — poll requires ref AND token.
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { ensureWalkinProvision, HOTSPOT_WALKIN_CUSTOMER_CODE, deviceIdentity } from "@/lib/hotspot";
import { flutterwaveAdapter } from "@/lib/payments/flutterwave";
import { mockAdapter } from "@/lib/payments/simulated";
import { maxNumericSuffix } from "@/lib/sequence";
import type { PaymentProviderAdapter } from "@/lib/payments/types";

export const PORTAL_PURCHASE_PREFIX = "VOUCHER_PURCHASE";
export const PORTAL_TOKEN_PREFIX = "portal-";

// --------------------------------------------------------------- pure helpers

/** purpose column payload: keeps the paid plan on the payment row itself (no schema change). */
export function portalPurchasePurpose(productCode: string): string {
  if (!/^[A-Z0-9][A-Z0-9-]{0,58}$/.test(productCode)) {
    throw Object.assign(new Error("Invalid product code"), { code: "INVALID_PRODUCT", status: 422 });
  }
  return `${PORTAL_PURCHASE_PREFIX}:${productCode}`;
}

export function productFromPurpose(purpose: string): string | null {
  if (!purpose.startsWith(`${PORTAL_PURCHASE_PREFIX}:`)) return null;
  const code = purpose.slice(PORTAL_PURCHASE_PREFIX.length + 1);
  return /^[A-Z0-9][A-Z0-9-]{0,58}$/.test(code) ? code : null;
}

/** The once-per-payment marker written into the VoucherTransaction note. */
export function activationNote(reference: string): string {
  return `Portal purchase ${refGuard(reference)}`;
}

/** Shared `#ref#` guard — transaction-note probes must never match a longer ref (PAY-000123 ⊄ PAY-0001234). */
export function refGuard(reference: string): string {
  return `#${reference}#`;
}

// ------------------------------------------------------- initiation-time reservation

/** VoucherTransaction.type written when initiation pins one central unit to a payment. */
export const RESERVATION_TX_TYPE = "PORTAL_RESERVED";
/** VoucherTransaction.type written when an unsettled payment's unit returns to stock. */
export const RESERVATION_RELEASED_TX_TYPE = "RESERVATION_RELEASED";

export function reservationNote(reference: string): string {
  return `Portal reservation for payment ${refGuard(reference)}`;
}

/**
 * Return a payment's reserved voucher unit to central stock (sweep round 3).
 * Called when the payment settles FAILED/EXPIRED, when provider initiation
 * fails, and by the stale-payment sweep. Guarded: only a unit still RESERVED
 * moves, so a settlement that already claimed it to SOLD is never undone.
 */
export async function releasePortalReservation(reference: string): Promise<boolean> {
  const marker = await db.voucherTransaction.findFirst({
    where: { type: RESERVATION_TX_TYPE, note: { contains: refGuard(reference) } },
    orderBy: { createdAt: "desc" },
    select: { voucherId: true },
  });
  if (!marker) return false;
  return releaseReservationById(marker.voucherId, `Payment ${refGuard(reference)} did not settle — unit returned to central stock`);
}

/**
 * Release primitive used by paths that already hold the reserved unit's id
 * (initiation failure branches, where the payment-marker row may not exist
 * yet — the reservation UPDATE has landed but the pinning note has not).
 */
export async function releaseReservationById(voucherId: string, reason: string): Promise<boolean> {
  const released = await db.voucher.updateMany({
    where: { id: voucherId, status: "RESERVED" },
    data: { status: "AVAILABLE" },
  });
  if (released.count !== 1) return false;
  await db.voucherTransaction.create({
    data: {
      voucherId,
      type: RESERVATION_RELEASED_TX_TYPE,
      actor: "captive_portal",
      note: reason.slice(0, 300),
    },
  }).catch(() => {}); // the stock release itself must never be masked by a note failure
  return true;
}

/**
 * Provider return URL: the hosted checkout strips all portal context, so the
 * buyer's ref+token ride in the query string of the return leg itself — the
 * portal page picks them up on mount and starts the authenticated poll.
 * Base may already carry a query (NAS params the portal preserved); params are
 * appended, never re-encoded destructively. Values here are ours (PAY-…/hex),
 * but encodeURIComponent keeps the helper honest.
 */
export function withReturnParams(base: string, reference: string, token: string): string {
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}pay=${encodeURIComponent(reference)}&ptok=${encodeURIComponent(token)}`;
}

/** token shape — 32 hex chars, minted here, never client-supplied. */
export function isPurchaseToken(v: string | null | undefined): v is string {
  return typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
}

/** Constant-time check that the caller's token matches the payment's idempotency key. */
export function verifyPurchaseToken(idempotencyKey: string | null | undefined, token: string): boolean {
  if (!idempotencyKey || !idempotencyKey.startsWith(PORTAL_TOKEN_PREFIX) || !isPurchaseToken(token)) return false;
  const a = Buffer.from(idempotencyKey.slice(PORTAL_TOKEN_PREFIX.length));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newPurchaseToken(): string {
  return randomBytes(16).toString("hex");
}

// ------------------------------------------------------------------ initiation

export type PortalPurchaseInitiation = {
  reference: string;
  token: string;
  provider: string;
  providerMode: "LIVE" | "TEST" | "SIMULATED";
  checkoutUrl: string | null;
  amountNaira: number;
  plan: { code: string; name: string; validityLabel: string };
  device: string;
};

function portalAdapter(): PaymentProviderAdapter {
  // Real hosted checkout when Flutterwave carries keys; otherwise the clearly
  // labelled simulation (checkoutUrl null — the lab settles it via the
  // settlePayment engine, never through a staff button on a FLW payment).
  return flutterwaveAdapter.isConfigured() ? flutterwaveAdapter : mockAdapter;
}

/**
 * Start an online plan purchase for a walk-in device: provision the walk-in
 * rows (idempotent), create the Payment at the SERVER retail price, initiate
 * the provider checkout. Idempotent per minted token (FR-PAY-004 unique key).
 */
export async function initiatePortalPurchase(opts: {
  planCode: string;
  mac?: string | null;
  ip?: string | null;
  nas?: string | null;
  redirectUrl?: string | null;
}): Promise<PortalPurchaseInitiation> {
  const correlation = newCorrelationId("hsp");
  const planCode = opts.planCode.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{0,58}$/.test(planCode)) {
    throw Object.assign(new Error("Choose a plan from the board"), { code: "INVALID_PLAN", status: 422 });
  }

  const product = await db.product.findUnique({ where: { code: planCode } });
  if (!product) {
    throw Object.assign(new Error("That plan does not exist — pick one from the board"), { code: "PLAN_NOT_FOUND", status: 404 });
  }
  // Same board contract as /api/hotspot/plans: only plans codes are sold for
  // (BR-012 wholesale-priced ACTIVE plans) can be bought online.
  if (product.status !== "ACTIVE" || product.wholesalePrice === null || product.retailPrice <= 0) {
    throw Object.assign(new Error("That plan is not sold online right now — buy a code from a Heedfx agent"), { code: "PLAN_NOT_SELLABLE", status: 422 });
  }
  // Never take money for a plan with no central stock behind it: the visitor
  // would pay and then wait on an operator refund. Boolean gate only — stock
  // counts never leave the platform.
  const centralStock = await db.voucher.count({ where: { productId: product.id, status: "AVAILABLE", ownerAgentId: null } });
  if (centralStock === 0) {
    throw Object.assign(new Error("This plan is temporarily out of stock online — buy a code from any Heedfx agent shop"), { code: "PLAN_OUT_OF_STOCK", status: 422 });
  }

  const identity = deviceIdentity(opts.mac, opts.ip);
  const nas = opts.nas
    ? await db.nASDevice.findFirst({ where: { OR: [{ code: opts.nas.trim().slice(0, 60) }, { ipAddress: opts.nas.trim().slice(0, 60) }] } })
    : null;
  await ensureWalkinProvision(identity, nas?.code ?? null);

  // Walk-in account + wallet (credit target of the verified settlement).
  const customer = await db.customer.findUnique({
    where: { code: HOTSPOT_WALKIN_CUSTOMER_CODE },
    include: { account: { include: { wallet: true } } },
  });
  if (!customer?.account) {
    throw Object.assign(new Error("Walk-in provisioning incomplete — try again"), { code: "PROVISION_INCOMPLETE", status: 500 });
  }
  let wallet = customer.account.wallet;
  if (!wallet) {
    wallet = await db.wallet.create({ data: { customerAccountId: customer.account.id } });
  }

  // Reserve ONE unit of central stock for THIS payment before any money can
  // move (sweep round 3 TOCTOU fix). The old flow gated initiation on a
  // count-only check and claimed the unit only at settlement: two buyers
  // could both initiate against the last unit, both pay, and the loser's
  // money sat SUCCESSFUL forever while every poll re-threw NO_STOCK. RESERVED
  // is a documented central-inventory status (SRS 6.2) — the redeem and
  // agent-sale rails refuse it, and the expiry sweep retires stale ones.
  let reservedVoucherId: string | null = null;
  for (let attempt = 0; attempt < 6 && !reservedVoucherId; attempt++) {
    const candidates = await db.voucher.findMany({
      where: { productId: product.id, status: "AVAILABLE", ownerAgentId: null },
      take: 2,
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (candidates.length === 0) break;
    for (const c of candidates) {
      const claimed = await db.voucher.updateMany({
        where: { id: c.id, status: "AVAILABLE", ownerAgentId: null },
        data: { status: "RESERVED" },
      });
      if (claimed.count === 1) {
        reservedVoucherId = c.id;
        break;
      }
    }
  }
  if (!reservedVoucherId) {
    throw Object.assign(new Error("This plan is temporarily out of stock online — buy a code from any Heedfx agent shop"), { code: "PLAN_OUT_OF_STOCK", status: 422 });
  }

  const adapter = portalAdapter();
  const token = newPurchaseToken();
  // Reference allocation is collision-recovering (sweep round 3): the old
  // count()+1 raced concurrent initiations onto the unique reference and 500'd
  // the loser AFTER a stock unit had already been reserved. Derive from the
  // highest issued numeric suffix and retry through P2002 — the same pattern
  // as customer registration — releasing the reservation if all retries lose.
  let payment: Awaited<ReturnType<typeof db.payment.create>> | null = null;
  let reference = "";
  for (let attempt = 0; attempt < 5 && !payment; attempt++) {
    // §43: prefix-scoped scan + maxNumericSuffix — the old take-12 string-desc
    // window is one non-numeric PAY-… sibling row away from the REF_EXHAUSTED
    // starvation outage (see src/lib/sequence.ts for the failure model).
    const recent = await db.payment.findMany({
      where: { reference: { startsWith: "PAY-" } },
      select: { reference: true },
    });
    const lastSeq = maxNumericSuffix(recent, "PAY-");
    reference = `PAY-${String(lastSeq + 1 + attempt).padStart(6, "0")}`;
    try {
      payment = await db.payment.create({
        data: {
          reference,
          provider: adapter.code,
          customerAccountId: customer.account.id,
          walletId: wallet.id,
          amount: product.retailPrice,
          purpose: portalPurchasePurpose(product.code),
          status: "INITIATED",
          idempotencyKey: `${PORTAL_TOKEN_PREFIX}${token}`,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") {
        await releaseReservationById(reservedVoucherId, `Payment creation failed before the reservation was pinned — unit returned to stock`).catch(() => {});
        throw err;
      }
    }
  }
  if (!payment) {
    await releaseReservationById(reservedVoucherId, `No payment reference could be allocated — unit returned to stock`).catch(() => {});
    throw Object.assign(new Error("Could not allocate a payment reference — try again"), { code: "REF_EXHAUSTED", status: 503 });
  }
  // Pin the reserved unit to this payment (the #ref# guard keeps probe
  // matching collision-safe across sequential references). If the pin itself
  // fails, the unit MUST go back to stock — an unpinned reservation would
  // strand stock with no release path.
  try {
    await db.voucherTransaction.create({
      data: {
        voucherId: reservedVoucherId,
        type: RESERVATION_TX_TYPE,
        actor: "captive_portal",
        note: reservationNote(reference),
      },
    });
  } catch {
    await releaseReservationById(reservedVoucherId, `Reservation pin failed — unit returned to stock`).catch(() => {});
    throw Object.assign(new Error("Could not reserve stock for this plan — try again"), { code: "RESERVATION_FAILED", status: 503 });
  }

  // Poll-authorization credential: the token is stored as the payment's unique
  // idempotency key so the status poll can authenticate the buyer with it
  // (constant-time compare). It is NOT a dedupe key — every initiation mints a
  // fresh token by design; double-click protection lives in the UI (the buy
  // button is disabled while a purchase is active) and settlement idempotency
  // (FR-PAY-004) is enforced at settlePayment's terminal-status dedupe plus the
  // FUND-<ref>/activation unique rows. (Sweep round 3: the old comment claimed
  // a re-POST dedupe that never existed — documentation now matches behaviour.)

  let initiation;
  try {
    initiation = await adapter.initiate({
      reference,
      amount: product.retailPrice,
      currency: "NGN",
      purpose: portalPurchasePurpose(product.code),
      customer: { name: `Hotspot walk-in ${identity}`, email: null, phone: null },
      redirectUrl: opts.redirectUrl ? withReturnParams(opts.redirectUrl, reference, token) : undefined,
    });
  } catch (err) {
    const e = err as Error & { code?: string };
    await db.payment.update({ where: { id: payment.id }, data: { status: "FAILED", failureReason: e.message.slice(0, 300) } });
    await releaseReservationById(reservedVoucherId, `Payment ${refGuard(reference)} failed at provider initiation — unit returned to stock`).catch(() => {}); // provider never took the money — the unit goes back to stock
    await audit({
      actor: null, action: "PORTAL_PURCHASE_INITIATE_FAILED", entityType: "Payment", entityId: payment.id,
      after: { reference, provider: adapter.code, reason: e.message }, source: "captive_portal", correlationId: correlation,
    });
    throw Object.assign(new Error("Payment provider is unavailable right now — try again shortly"), { code: e.code ?? "PROVIDER_ERROR", status: 502 });
  }

  await db.payment.update({
    where: { id: payment.id },
    data: { providerRef: initiation.providerRef, checkoutUrl: initiation.checkoutUrl ?? null, status: "PENDING" },
  });
  await audit({
    actor: null, action: "PORTAL_PURCHASE_INITIATED", entityType: "Payment", entityId: payment.id,
    after: { reference, plan: product.code, amount: product.retailPrice, provider: adapter.code, providerMode: initiation.mode, device: identity, correlationId: correlation },
    source: "captive_portal",
  });

  return {
    reference,
    token,
    provider: adapter.code,
    providerMode: initiation.mode,
    checkoutUrl: initiation.checkoutUrl ?? null,
    amountNaira: product.retailPrice / 100,
    plan: {
      code: product.code,
      name: product.name,
      validityLabel: product.validityHours ? `${product.validityHours}h access` : product.validityDays ? `${product.validityDays}-day plan` : "plan",
    },
    device: identity,
  };
}

// ------------------------------------------------------------------ activation

export type PortalActivation = { activated: boolean; alreadyActivated: boolean; code: string };

/**
 * Sell ONE unit of central stock of the paid plan to the walk-in account
 * (status SOLD — exactly the lifecycle an agent sale produces, BR-012's
 * sold-before-redeemed is therefore satisfied), stamped with the payment
 * reference. Idempotent via the #ref# transaction marker; concurrent callers
 * lose the guarded claim and re-read the winner's marker.
 */
export async function activatePortalVoucher(reference: string): Promise<PortalActivation> {
  const correlation = newCorrelationId("hsp");
  const payment = await db.payment.findUnique({ where: { reference } });
  if (!payment) throw Object.assign(new Error("Payment not found"), { code: "NOT_FOUND", status: 404 });
  const productCode = productFromPurpose(payment.purpose);
  if (!productCode) throw Object.assign(new Error("Payment is not a portal plan purchase"), { code: "NOT_PORTAL_PURCHASE", status: 422 });

  const existing = await findActivation(reference);
  if (existing) return { activated: true, alreadyActivated: true, code: existing };

  const product = await db.product.findUnique({ where: { code: productCode } });
  if (!product) throw Object.assign(new Error(`Plan ${productCode} vanished — operator must refund ${reference}`), { code: "PRODUCT_NOT_FOUND", status: 500 });

  const walkin = await db.customer.findUnique({
    where: { code: HOTSPOT_WALKIN_CUSTOMER_CODE },
    include: { account: { select: { id: true } } },
  });
  if (!walkin?.account) throw Object.assign(new Error("Walk-in account missing — operator must refund"), { code: "PROVISION_INCOMPLETE", status: 500 });
  const accountId: string = walkin.account.id;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const sold = await db.$transaction(async (tx) => {
        // Sweep round 3 — claim THIS payment's reserved unit first: initiation
        // pinned one central unit (AVAILABLE → RESERVED) so a paid buyer can
        // never race another visitor for the last stock. Fall back to any
        // AVAILABLE unit (self-heal for reservations released by the rescue
        // path and for payments minted before reservations existed).
        const pin = await tx.voucherTransaction.findFirst({
          where: { type: RESERVATION_TX_TYPE, note: { contains: refGuard(reference) } },
          orderBy: { createdAt: "desc" },
          select: { voucherId: true },
        });
        let v = null as Awaited<ReturnType<typeof tx.voucher.findFirst>> | null;
        if (pin) {
          const reservedRow = await tx.voucher.findFirst({ where: { id: pin.voucherId, status: "RESERVED" } });
          if (reservedRow) {
            const claimed = await tx.voucher.updateMany({
              where: { id: reservedRow.id, status: "RESERVED" },
              data: { status: "SOLD", soldAt: new Date(), soldToAccount: accountId, retailPrice: payment.amount },
            });
            if (claimed.count === 1) v = reservedRow;
          }
        }
        if (!v) {
          // Fallback claim — state-guarded, FR-VCH-007 atomic: only still-central
          // AVAILABLE stock can move; a concurrent activation/purchase loses the
          // claim and the whole transaction rolls back (no orphan SOLD or marker).
          const candidates = await tx.voucher.findMany({
            where: { productId: product.id, status: "AVAILABLE", ownerAgentId: null },
            take: 1,
            orderBy: { createdAt: "asc" },
          });
          const c = candidates[0];
          if (!c) throw Object.assign(new Error(`Central stock exhausted for ${product.code} — operator must refund ${reference} or restock`), { code: "NO_STOCK", status: 409 });
          const claimed = await tx.voucher.updateMany({
            where: { id: c.id, status: "AVAILABLE", ownerAgentId: null },
            data: { status: "SOLD", soldAt: new Date(), soldToAccount: accountId, retailPrice: payment.amount },
          });
          if (claimed.count === 0) throw Object.assign(new Error("CONCURRENT_CLAIM"), { code: "CONCURRENT_CLAIM" });
          v = c;
        }
        await tx.voucherTransaction.create({
          data: {
            voucherId: v.id,
            type: "SOLD_TO_CUSTOMER",
            actor: "captive_portal",
            note: `${activationNote(reference)} — online retail sale @ ₦${(payment.amount / 100).toFixed(2)} (${payment.provider}${payment.providerRef ? ` ${payment.providerRef}` : ""})`,
          },
        });
        return v.code;
      });
      await audit({
        actor: null, action: "PORTAL_VOUCHER_ACTIVATED", entityType: "Payment", entityId: payment.id,
        after: { reference, plan: product.code, voucher: `${sold.slice(0, 9)}${"-".repeat(Math.max(0, sold.length - 9))}`, amount: payment.amount, correlationId: correlation },
        source: "captive_portal",
      });
      return { activated: true, alreadyActivated: false, code: sold };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "CONCURRENT_CLAIM") continue; // a parallel activation is winning — re-read below
      throw err;
    }
  }
  // All claim attempts lost — either the concurrent winner's marker is now
  // visible (return ITS code: the buyer gets exactly one code either way) or
  // the race is still unwinding and the next poll resolves it.
  const winner = await findActivation(reference);
  if (winner) return { activated: true, alreadyActivated: true, code: winner };
  throw Object.assign(new Error("Activation is being processed — poll again"), { code: "CONCURRENT_ACTIVATION", status: 409 });
}

async function findActivation(reference: string): Promise<string | null> {
  const tx = await db.voucherTransaction.findFirst({
    where: { type: "SOLD_TO_CUSTOMER", note: { contains: activationNote(reference) } },
    orderBy: { createdAt: "desc" },
    select: { voucher: { select: { code: true } } },
  });
  return tx?.voucher.code ?? null;
}

// ---------------------------------------------------------------- poll status

export type PortalPurchaseStatus =
  | { status: "PENDING" | "INITIATED"; provider: string; providerMode: string; plan: string; amountNaira: number }
  | { status: "SUCCESSFUL"; provider: string; providerMode: string; plan: string; amountNaira: number; code: string }
  | { status: "FAILED" | "EXPIRED" | "REVERSED"; provider: string; providerMode: string; plan: string; amountNaira: number; failureReason: string };

/** Provider mode projection for the poll — LIVE/TEST for real rails, SIMULATED otherwise. */
function modeOf(provider: string): string {
  return provider === "FLUTTERWAVE" || provider === "PAYSTACK" ? "LIVE" : "SIMULATED";
}

/**
 * Buyer-safe failure copy (sweep round 3): the payment row's failureReason is
 * an internal diagnostic (raw adapter errors, operator instructions, refund
 * bookkeeping) and used to be replayed verbatim to the buyer. Allow-list the
 * honest, actionable patterns; everything else degrades to generic copy while
 * the full detail stays on the payment register for staff.
 */
export function buyerSafeFailureReason(raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (!v) return "The payment did not complete";
  // The webhook writes `Amount mismatch: provider X vs initiated Y`.
  if (/^Amount mismatch[: ]/.test(v)) return "The payment amount did not match the plan price — the provider returned your money.";
  if (/^Fully refunded |^Partially refunded /.test(v)) return v;
  if (/^Provider status /.test(v)) return "The payment was cancelled or declined at the payment provider.";
  if (v === "Payment window elapsed") return v;
  if (/Central stock exhausted/.test(v)) return "Your payment arrived just as stock ran out — the operator at this hotspot owes you a refund or a code. Please contact the Heedfx agent.";
  return "The payment did not complete — no access was granted. If you were charged, contact the Heedfx agent at this hotspot with your payment reference.";
}

/**
 * Buyer-authenticated status poll. On SUCCESSFUL it guarantees the activation
 * exists (self-heal for a crash between credit and sell) and returns the code
 * — only ever to the token holder.
 */
export async function portalPurchaseStatus(opts: { reference: string; token: string }): Promise<PortalPurchaseStatus> {
  const reference = opts.reference.trim().toUpperCase();
  if (!/^PAY-[0-9]{6}$/.test(reference)) {
    throw Object.assign(new Error("Unknown payment reference"), { code: "NOT_FOUND", status: 404 });
  }
  const payment = await db.payment.findUnique({ where: { reference } });
  // 404 vs 403: an unknown reference and a wrong token must not be
  // distinguishable by probe value — both surface the same generic NOT_FOUND
  // unless the reference exists AND the token verifies.
  if (!payment || !verifyPurchaseToken(payment.idempotencyKey, opts.token)) {
    throw Object.assign(new Error("Payment not found — open the portal receipt link again"), { code: "NOT_FOUND", status: 404 });
  }
  const plan = productFromPurpose(payment.purpose) ?? "plan";
  const base = { provider: payment.provider, providerMode: modeOf(payment.provider), plan, amountNaira: payment.amount / 100 };

  if (payment.status === "SUCCESSFUL") {
    const act = await activatePortalVoucher(reference); // idempotent — self-heal path
    return { status: "SUCCESSFUL", ...base, code: act.code };
  }
  if (["FAILED", "EXPIRED", "REVERSED"].includes(payment.status)) {
    return { status: payment.status as "FAILED" | "EXPIRED" | "REVERSED", ...base, failureReason: buyerSafeFailureReason(payment.failureReason) };
  }
  return { status: "PENDING", ...base };
}
