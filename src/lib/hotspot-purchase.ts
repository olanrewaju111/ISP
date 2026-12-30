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
import { normalizeHotspotClientMac } from "@/lib/hotspot-mac";
import { flutterwaveAdapter } from "@/lib/payments/flutterwave";
import { mockAdapter } from "@/lib/payments/simulated";
import { maxNumericSuffix } from "@/lib/sequence";
import type { PaymentProviderAdapter, ProviderInitiation } from "@/lib/payments/types";
import { portalRefundAccessState } from "@/lib/payments/refund-lifecycle";
import { safePaymentInitiationFailure } from "@/lib/payment-errors";
import { promoFailureAudit } from "@/lib/promo-audit";
import {
  isWalkinPromo, walkinConfigOf, evaluateWalkinEligibility, bestWalkinPromo,
  discountKoboFor, discountLabel, reserveWalkinRedemption, releaseWalkinRedemption,
  confirmWalkinRedemption, PromoError,
} from "@/lib/walkin-promos";

export const PORTAL_PURCHASE_PREFIX = "VOUCHER_PURCHASE";
export const PORTAL_TOKEN_PREFIX = "portal-";

/** Walk-in promo reservation release — the failure/expire mirror of reserveWalkinRedemption (re-exported so callers release both reservations from one module). */
export { releaseWalkinRedemption as releaseWalkinReservation } from "@/lib/walkin-promos";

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

/**
 * Persist provider checkout metadata without regressing a payment that a fast
 * verified webhook has already settled. The INITIATED -> PENDING transition is
 * a compare-and-set; terminal states always win over the slower initiate call.
 */
export async function persistPortalInitiationResult(
  paymentId: string,
  initiation: { providerRef?: string | null; checkoutUrl?: string | null },
  paymentClient: typeof db.payment = db.payment,
): Promise<string> {
  const claimed = await paymentClient.updateMany({
    where: { id: paymentId, status: "INITIATED" },
    data: { providerRef: initiation.providerRef ?? null, checkoutUrl: initiation.checkoutUrl ?? null, status: "PENDING" },
  });
  if (claimed.count === 1) return "PENDING";

  const current = await paymentClient.findUnique({ where: { id: paymentId }, select: { status: true } });
  if (!current) throw Object.assign(new Error("Payment disappeared after provider initiation"), { code: "PAYMENT_NOT_FOUND", status: 409 });
  if (!["SUCCESSFUL", "FAILED", "EXPIRED", "REVERSED", "PENDING"].includes(current.status)) {
    throw Object.assign(new Error(`Payment entered unexpected state ${current.status} after provider initiation`), { code: "PAYMENT_STATE_CONFLICT", status: 409 });
  }
  return current.status;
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
  /** The walk-in promo applied to this charge (null = full retail price). */
  promo: { code: string; name: string; discountLabel: string; originalNaira: number; priceNaira: number } | null;
};

/**
 * Walk-in promo selection for ONE portal purchase (see src/lib/walkin-promos.ts).
 * An explicit promoCode must match an ACTIVE walkin-channel promo eligible for
 * this plan/NAS; with no code the best eligible auto-apply promo wins. The
 * buyer never names a price — the SERVER computes the discounted charge.
 */
async function selectWalkinPromo(opts: {
  promoCode: string | null;
  planCode: string;
  retailKobo: number;
  nasCode: string | null;
  deviceIdentity: string;
}): Promise<
  | { id: string; code: string; name: string; discountType: string | null; discountValue: number | null; entitlementType: string; entitlementJson: string; maxRedemptions: number | null; allocatedCount: number; budgetKobo: number | null; maxPerDevice: number | null }
  | null
> {
  const now = new Date();
  if (opts.promoCode) {
    const promo = await db.promotion.findUnique({ where: { code: opts.promoCode } });
    if (!promo || !isWalkinPromo(promo.channelsJson)) {
      throw Object.assign(new Error("That promo code is not recognised — clear the field to continue at the normal price"), { code: "PROMO_INVALID", status: 422 });
    }
    const verdict = evaluateWalkinEligibility(
      { status: promo.status, startsAt: promo.startsAt, endsAt: promo.endsAt, channelsJson: promo.channelsJson, config: walkinConfigOf(promo.eligibilityJson) },
      { now, planCode: opts.planCode, nasCode: opts.nasCode, deviceIdentity: opts.deviceIdentity },
    );
    if (!verdict.ok) {
      const copy: Record<string, string> = {
        PROMO_INACTIVE: "That promotion is not running right now",
        PROMO_WINDOW: "That promotion is outside its validity window",
        PLAN_NOT_ELIGIBLE: "That promotion does not apply to this plan",
        NAS_NOT_ELIGIBLE: "That promotion is only available at selected hotspot locations",
        NOT_WALKIN_PROMO: "That promo code is not recognised",
      };
      throw Object.assign(new Error(copy[verdict.reason] ?? "That promotion cannot be applied here"), { code: verdict.reason, status: 422 });
    }
    return promo;
  }
  // Auto-apply: best eligible ACTIVE walk-in promo for this plan (window
  // pre-filtered in the query; plan/NAS targeting re-checked per row).
  const actives = await db.promotion.findMany({
    where: { status: "ACTIVE", startsAt: { lte: now }, endsAt: { gte: now } },
    take: 100,
    orderBy: { createdAt: "desc" },
  });
  const walkin = actives.filter((p) => isWalkinPromo(p.channelsJson));
  return bestWalkinPromo(walkin, opts.planCode, opts.retailKobo, now);
}

function portalAdapter(): PaymentProviderAdapter {
  // Real hosted checkout when Flutterwave carries keys; otherwise the clearly
  // labelled simulation (checkoutUrl null — the lab settles it via the
  // settlePayment engine, never through a staff button on a FLW payment).
  return flutterwaveAdapter.isConfigured() ? flutterwaveAdapter : mockAdapter;
}

/**
 * Start an online plan purchase for a walk-in device: provision the walk-in
 * rows (idempotent), select the best eligible walk-in promo (explicit code or
 * auto-apply), create the Payment at the SERVER price (retail minus promo
 * discount — the buyer never submits an amount), initiate the provider
 * checkout and reserve the promo redemption. Idempotent per minted token
 * (FR-PAY-004 unique key).
 */
export async function initiatePortalPurchase(opts: {
  planCode: string;
  mac?: string | null;
  ip?: string | null;
  nas?: string | null;
  redirectUrl?: string | null;
  promoCode?: string | null;
}): Promise<PortalPurchaseInitiation> {
  const correlation = newCorrelationId("hsp");
  const mac = normalizeHotspotClientMac(opts.mac);
  if (!mac) {
    throw Object.assign(new Error("We couldn't identify your device. Reconnect to the myWorldConnect Wi-Fi network and reopen the hotspot page."), { code: "MISSING_DEVICE_MAC", status: 422 });
  }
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
    throw Object.assign(new Error("That plan is not sold online right now — buy a code from a myWorldConnect agent"), { code: "PLAN_NOT_SELLABLE", status: 422 });
  }
  // Never take money for a plan with no central stock behind it: the visitor
  // would pay and then wait on an operator refund. Boolean gate only — stock
  // counts never leave the platform.
  const centralStock = await db.voucher.count({ where: { productId: product.id, status: "AVAILABLE", ownerAgentId: null } });
  if (centralStock === 0) {
    throw Object.assign(new Error("This plan is temporarily out of stock online — buy a code from any myWorldConnect agent shop"), { code: "PLAN_OUT_OF_STOCK", status: 422 });
  }

  const identity = deviceIdentity(mac, opts.ip);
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

  // Walk-in promo: explicit code (validated strictly) or the best eligible
  // auto-apply promo. The discount is decided BEFORE any money moves — the
  // payment is created at the discounted SERVER-authoritative amount and the
  // redemption row is reserved (RESERVED) once the payment exists, mirroring
  // the stock reservation lifecycle.
  const promoCodeNorm = opts.promoCode?.trim().toUpperCase() || null;
  const chosenPromo = await selectWalkinPromo({
    promoCode: promoCodeNorm,
    planCode: product.code,
    retailKobo: product.retailPrice,
    nasCode: nas?.code ?? null,
    deviceIdentity: identity,
  });
  const promoDiscountKobo = chosenPromo ? discountKoboFor(chosenPromo, product.retailPrice) : 0;
  const chargeKobo = product.retailPrice - promoDiscountKobo;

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
    throw Object.assign(new Error("This plan is temporarily out of stock online — buy a code from any myWorldConnect agent shop"), { code: "PLAN_OUT_OF_STOCK", status: 422 });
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
          amount: chargeKobo,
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
  // Reserve the promo redemption NOW (payment id exists) — before the provider
  // checkout opens. Caps count against intent; a lost cap race fails the
  // payment and releases the stock unit, exactly like the pin failure below.
  let reservedPromo: Awaited<ReturnType<typeof reserveWalkinRedemption>> | null = null;
  if (chosenPromo) {
    try {
      reservedPromo = await reserveWalkinRedemption({
        promo: chosenPromo,
        paymentId: payment.id,
        customerAccountId: customer.account.id,
        deviceIdentity: identity,
        retailKobo: product.retailPrice,
        actor: "captive_portal",
      });
    } catch (err) {
      const isPromoErr = err instanceof PromoError;
      await db.payment.update({ where: { id: payment.id }, data: { status: "FAILED", failureReason: "Promo reservation failed" } });
      await releaseReservationById(reservedVoucherId, `Promo reservation failed for ${refGuard(reference)} — unit returned to stock`).catch(() => {});
      await audit({
        actor: null, action: "PORTAL_PURCHASE_INITIATE_FAILED", entityType: "Payment", entityId: payment.id,
        after: { reference, ...promoFailureAudit("reservation", err, isPromoErr), correlationId: correlation },
        source: "captive_portal",
      }).catch(() => {});
      if (isPromoErr) throw err;
      throw Object.assign(new Error("Could not apply the promotion — try again"), { code: "PROMO_RESERVE_FAILED", status: 503 });
    }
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

  let initiation: ProviderInitiation;
  let providerInitResponseLost = false;
  try {
    initiation = await adapter.initiate({
      reference,
      amount: chargeKobo,
      currency: "NGN",
      purpose: portalPurchasePurpose(product.code),
      customer: { name: `Hotspot walk-in ${identity}`, email: null, phone: null },
      redirectUrl: opts.redirectUrl ? withReturnParams(opts.redirectUrl, reference, token) : undefined,
      correlationId: correlation,
    });
  } catch (err) {
    const failure = safePaymentInitiationFailure(err);
    // A provider timeout is ambiguous: a verified webhook may already have
    // settled the payment even though initiate() failed to return. Only mark
    // FAILED if this request still owns the INITIATED state.
    const failed = await db.payment.updateMany({
      where: { id: payment.id, status: "INITIATED" },
      data: { status: "FAILED", failureReason: failure.failureReason },
    });
    if (failed.count === 1) {
      await releaseReservationById(reservedVoucherId, `Payment ${refGuard(reference)} failed at provider initiation — unit returned to stock`).catch(() => {});
      if (reservedPromo) await releaseWalkinRedemption(reference).catch(() => {});
      await audit({
        actor: null, action: "PORTAL_PURCHASE_INITIATE_FAILED", entityType: "Payment", entityId: payment.id,
        after: { reference, provider: adapter.code, errorCode: failure.code, errorClass: failure.errorClass }, source: "captive_portal", correlationId: correlation,
      });
      throw Object.assign(new Error(failure.publicMessage), { code: failure.code, status: 502 });
    }

    const current = await db.payment.findUnique({ where: { id: payment.id }, select: { status: true, providerRef: true } });
    if (current?.status !== "SUCCESSFUL") {
      if (current?.status === "FAILED" || current?.status === "EXPIRED") {
        await releaseReservationById(reservedVoucherId, `Payment ${refGuard(reference)} did not settle — unit returned to stock`).catch(() => {});
        if (reservedPromo) await releaseWalkinRedemption(reference).catch(() => {});
      }
      throw Object.assign(new Error("Payment provider outcome is being reconciled — retry the purchase status check"), { code: "PROVIDER_OUTCOME_UNKNOWN", status: 409 });
    }

    // Return the token and reference so the buyer can poll the already-settled
    // payment and recover the voucher even though the provider HTTP call timed out.
    initiation = {
      providerRef: current.providerRef ?? "",
      checkoutUrl: null,
      mode: adapter.configSummary().mode,
    };
    providerInitResponseLost = true;
  }

  // A fast webhook may already have settled this payment while initiate() returned.
  await persistPortalInitiationResult(payment.id, initiation);
  await audit({
    actor: null, action: "PORTAL_PURCHASE_INITIATED", entityType: "Payment", entityId: payment.id,
    after: { reference, plan: product.code, amount: chargeKobo, promo: chosenPromo?.code ?? null, provider: adapter.code, providerMode: initiation.mode, providerInitResponseLost, device: identity, correlationId: correlation },
    source: "captive_portal",
  });

  return {
    reference,
    token,
    provider: adapter.code,
    providerMode: initiation.mode,
    checkoutUrl: initiation.checkoutUrl ?? null,
    amountNaira: chargeKobo / 100,
    plan: {
      code: product.code,
      name: product.name,
      validityLabel: product.validityHours ? `${product.validityHours}h access` : product.validityDays ? `${product.validityDays}-day plan` : "plan",
    },
    device: identity,
    promo: chosenPromo
      ? {
          code: chosenPromo.code,
          name: chosenPromo.name,
          discountLabel: discountLabel(chosenPromo) ?? "discounted",
          originalNaira: product.retailPrice / 100,
          priceNaira: chargeKobo / 100,
        }
      : null,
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
  if (payment.status !== "SUCCESSFUL" || payment.refundedAmount > 0 || payment.refundReservedAmount > 0) {
    throw Object.assign(new Error("Payment is not eligible for voucher activation"), { code: "REFUND_OR_UNSETTLED", status: 409 });
  }
  const refundRows = await db.refund.findMany({ where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } }, select: { status: true }, take: 1 });
  if (refundRows.length) throw Object.assign(new Error("Voucher activation is blocked by a refund or reconciliation"), { code: "REFUND_OR_UNSETTLED", status: 409 });
  // Serialize activation against refund reservation on the Payment row. The
  // refund endpoint uses the same row as its compare-and-swap boundary.
  const activationClaim = await db.payment.updateMany({
    where: { id: payment.id, status: "SUCCESSFUL", refundedAmount: 0, refundReservedAmount: 0 },
    data: { updatedAt: new Date() },
  });
  if (activationClaim.count !== 1) throw Object.assign(new Error("Voucher activation is blocked by a refund or unsettled payment"), { code: "REFUND_OR_UNSETTLED", status: 409 });

  const existing = await findActivation(reference);
  if (existing) {
    // Retry promo confirmation on every idempotent activation poll. A previous
    // process may have committed the voucher sale but crashed before granting
    // the bonus entitlement.
    await confirmWalkinRedemption(reference).catch((err) => {
      audit({
        actor: null, action: "PROMO_WALKIN_CONFIRM_RETRY_FAILED", entityType: "Payment", entityId: payment.id,
        after: { reference, ...promoFailureAudit("confirmation", err) },
        source: "captive_portal",
      }).catch(() => {});
    });
    return { activated: true, alreadyActivated: true, code: existing };
  }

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
        const currentPayment = await tx.payment.updateMany({
          where: { id: payment.id, status: "SUCCESSFUL", refundedAmount: 0, refundReservedAmount: 0 },
          data: { updatedAt: new Date() },
        });
        if (currentPayment.count !== 1) throw Object.assign(new Error("Payment refund state changed before voucher activation"), { code: "REFUND_OR_UNSETTLED", status: 409 });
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
      // Walk-in promo redemption: the sale is the CONFIRM gate — the RESERVED
      // redemption flips to CONFIRMED and any bonus data is granted here.
      // Idempotent (state-guarded transition) and best-effort: a failure is
      // audited but never blocks the buyer's code (the poll re-runs this).
      await confirmWalkinRedemption(reference).catch((err) => {
        audit({
          actor: null, action: "PROMO_WALKIN_CONFIRM_FAILED", entityType: "Payment", entityId: payment.id,
          after: { reference, ...promoFailureAudit("confirmation", err) },
          source: "captive_portal",
        }).catch(() => {});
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
  // This helper is a disclosure boundary, not merely an activation lookup.
  // Historical sale markers survive revocation for audit, so always re-check
  // the authoritative payment/refund state before selecting or returning code.
  const payment = await db.payment.findUnique({
    where: { reference },
    select: { id: true, status: true, refundedAmount: true, refundReservedAmount: true, capturedAmount: true },
  });
  if (!payment || payment.status !== "SUCCESSFUL" || payment.refundedAmount > 0 || payment.refundReservedAmount > 0) return null;
  const blockingRefund = await db.refund.findFirst({
    where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } },
    select: { id: true },
  });
  if (blockingRefund) return null;
  const tx = await db.voucherTransaction.findFirst({
    where: {
      type: "SOLD_TO_CUSTOMER",
      note: { contains: activationNote(reference) },
      voucher: { status: { in: ["SOLD", "REDEEMED"] } },
    },
    orderBy: { createdAt: "desc" },
    select: { voucher: { select: { code: true, status: true } } },
  });
  // Re-read the payment after finding the marker to narrow the race with
  // concurrent refund reservation. The caller's portal poll performs another
  // state check before emitting the code.
  const [current, currentRefund] = await Promise.all([
    db.payment.findUnique({
      where: { id: payment.id },
      select: { status: true, refundedAmount: true, refundReservedAmount: true },
    }),
    db.refund.findFirst({
      where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } },
      select: { id: true },
    }),
  ]);
  if (!tx || !current || currentRefund || current.status !== "SUCCESSFUL" || current.refundedAmount > 0 || current.refundReservedAmount > 0) return null;
  return tx.voucher.status === "SOLD" || tx.voucher.status === "REDEEMED" ? tx.voucher.code : null;
}

// ---------------------------------------------------------------- poll status

export type PortalPurchaseStatus =
  | { status: "PENDING" | "INITIATED"; provider: string; providerMode: string; plan: string; amountNaira: number }
  | { status: "SUCCESSFUL"; provider: string; providerMode: string; plan: string; amountNaira: number; code: string }
  | { status: "FAILED" | "EXPIRED" | "REVERSED"; provider: string; providerMode: string; plan: string; amountNaira: number; failureReason: string }
  | { status: "REFUND_PENDING" | "REFUNDED"; provider: string; providerMode: string; plan: string; amountNaira: number; message: string };

/** Provider mode projection for the poll — LIVE/TEST for real rails, SIMULATED otherwise. */
function modeOf(provider: string): string {
  return ["FLUTTERWAVE", "OPAY"].includes(provider) ? "LIVE" : "SIMULATED";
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
  // Never promise a return of funds from a mismatch or a provider submission.
  if (/^Amount mismatch[: ]/.test(v)) return "The payment amount did not match the plan price. Your payment is under review; contact the hotspot agent with your reference.";
  if (/^(?:Fully|Partially) refunded\b/i.test(v)) return "A refund has been recorded for this purchase. Voucher access is unavailable; contact the hotspot agent with your payment reference.";
  if (/^Provider status /.test(v)) return "The payment was cancelled or declined at the payment provider.";
  if (v === "Payment window elapsed") return v;
  if (/Central stock exhausted/.test(v)) return "Your payment arrived just as stock ran out — the operator at this hotspot owes you a refund or a code. Please contact the myWorldConnect agent.";
  return "The payment did not complete — no access was granted. If you were charged, contact the myWorldConnect agent at this hotspot with your payment reference.";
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
  const refundRows = await db.refund.findMany({
    where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } },
    orderBy: { createdAt: "desc" }, select: { status: true }, take: 1,
  });
  const accessState = portalRefundAccessState({
    paymentStatus: payment.status,
    captured: payment.capturedAmount ?? 0,
    refunded: payment.refundedAmount,
    reserved: payment.refundReservedAmount,
    refundStatuses: refundRows.map((row) => row.status),
  });
  if (accessState === "REFUNDED") {
    return { status: "REFUNDED", ...base, message: "This purchase has been refunded. The voucher is no longer available." };
  }
  if (accessState === "REFUND_PENDING") {
    return { status: "REFUND_PENDING", ...base, message: "This purchase is under refund review. Voucher access is temporarily blocked." };
  }

  if (accessState === "AVAILABLE") {
    const act = await activatePortalVoucher(reference); // idempotent — self-heal path
    // A refund may be reserved immediately after activation commits. Re-check
    // before disclosing the bearer voucher secret to the browser.
    const latest = await db.payment.findUnique({
      where: { id: payment.id },
      select: { status: true, capturedAmount: true, refundedAmount: true, refundReservedAmount: true },
    });
    const latestRefund = await db.refund.findFirst({
      where: { paymentId: payment.id, status: { in: ["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW", "CONFIRMED"] } },
      select: { status: true },
    });
    const latestState = portalRefundAccessState({
      paymentStatus: latest?.status ?? "FAILED",
      captured: latest?.capturedAmount ?? 0,
      refunded: latest?.refundedAmount ?? 0,
      reserved: latest?.refundReservedAmount ?? 0,
      refundStatuses: latestRefund ? [latestRefund.status] : [],
    });
    if (latestState === "REFUNDED") {
      return { status: "REFUNDED", ...base, message: "This purchase has been refunded. The voucher is no longer available." };
    }
    if (latestState !== "AVAILABLE") {
      return { status: "REFUND_PENDING", ...base, message: "This purchase is under refund review. Voucher access is temporarily blocked." };
    }
    return { status: "SUCCESSFUL", ...base, code: act.code };
  }
  if (["FAILED", "EXPIRED", "REVERSED"].includes(payment.status)) {
    return { status: payment.status as "FAILED" | "EXPIRED" | "REVERSED", ...base, failureReason: buyerSafeFailureReason(payment.failureReason) };
  }
  return { status: "PENDING", ...base };
}
