import { createHash } from "node:crypto";
// Subscription engine — FR-SUB-001..018, FR-REN-001..013, SRS 6.1 lifecycle
// States: DRAFT → PENDING_PAYMENT → SCHEDULED → ACTIVE → EXPIRED | SUSPENDED | CANCELLED | FAILED
import { db } from "@/lib/db";
import { HOTSPOT_WALKIN_CUSTOMER_CODE } from "@/lib/social-bundles";
import { audit, auditInTx, newCorrelationId } from "@/lib/audit";
import { debitWallet, debitWalletInTx, creditWallet, WalletError, notifyAccount } from "@/lib/wallet";
import { recordEnforcement } from "@/lib/network";
import { dispatchEnforcement } from "@/lib/gateway";
import { getNumberSetting } from "@/lib/settings";
import { bankCycleRollover } from "@/lib/rollover";
import { maxNumericSuffix } from "@/lib/sequence";
import { logEvent } from "@/lib/observability";
import type { SessionUser } from "@/lib/auth";

export type SubStatus = "DRAFT" | "PENDING_PAYMENT" | "SCHEDULED" | "ACTIVE" | "EXPIRED" | "SUSPENDED" | "CANCELLED" | "FAILED";

const ALLOWED_TRANSITIONS: Record<SubStatus, SubStatus[]> = {
  DRAFT: ["PENDING_PAYMENT", "SCHEDULED", "ACTIVE", "CANCELLED"], // ACTIVE via internal activation after wallet debit
  PENDING_PAYMENT: ["SCHEDULED", "ACTIVE", "CANCELLED", "FAILED"],
  SCHEDULED: ["ACTIVE", "CANCELLED", "FAILED"],
  ACTIVE: ["EXPIRED", "SUSPENDED", "CANCELLED"],
  EXPIRED: ["ACTIVE"], // renewal of a lapsed subscription
  SUSPENDED: ["ACTIVE", "CANCELLED"],
  CANCELLED: [],
  FAILED: ["PENDING_PAYMENT", "CANCELLED"],
};

export class SubError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function validateTransition(from: SubStatus, to: SubStatus): void {
  if (!ALLOWED_TRANSITIONS[from]?.includes(to)) {
    throw new SubError("INVALID_TRANSITION", `Transition ${from} → ${to} is not permitted (SRS 6.1)`);
  }
}

let refSeq: number | null = null;
/** DB-initialized reference generator — survives server restarts without collision. */
async function nextSubSeq(): Promise<number> {
  if (refSeq === null) {
    // §43: prefix-scoped scan + maxNumericSuffix — the string-desc findFirst
    // resets the sequence (isNaN → count() fallback, which re-walks deletion
    // gaps) as soon as one non-numeric or wider-digit HFX-SUB- row tops the
    // table; see src/lib/sequence.ts.
    const rows = await db.subscription.findMany({ where: { reference: { startsWith: "HFX-SUB-" } }, select: { reference: true } });
    refSeq = maxNumericSuffix(rows, "HFX-SUB-");
  }
  refSeq += 1;
  return refSeq;
}
export async function newSubRef(): Promise<string> {
  return `HFX-SUB-${String(await nextSubSeq()).padStart(6, "0")}`;
}

function computeExpiry(product: { validityDays: number | null; validityHours: number | null }, activation: Date): Date {
  if (product.validityHours) return new Date(activation.getTime() + product.validityHours * 36e5);
  const d = product.validityDays ?? 30;
  return new Date(activation.getTime() + d * 864e5);
}

/** Eligibility check (FR-SUB-002/FR-SUB-014): product category, service category, location. */
export async function checkEligibility(productId: string, serviceId: string): Promise<void> {
  const [product, service] = await Promise.all([
    db.product.findUnique({ where: { id: productId } }),
    db.service.findUnique({ where: { id: serviceId }, include: { account: { include: { customer: true } } } }),
  ]);
  if (!product) throw new SubError("PRODUCT_NOT_FOUND", "Product not found", 404);
  if (!service) throw new SubError("SERVICE_NOT_FOUND", "Service not found", 404);
  if (product.status !== "ACTIVE") throw new SubError("PRODUCT_INACTIVE", `Product ${product.code} is not active`);
  if (product.effectiveFrom > new Date()) throw new SubError("PRODUCT_NOT_EFFECTIVE", "Product is not yet effective");
  if (product.effectiveTo && product.effectiveTo < new Date()) throw new SubError("PRODUCT_EXPIRED", "Product terms have expired");
  const cat = JSON.parse(product.serviceCategories || "[]") as string[];
  if (cat.length > 0 && !cat.includes(service.account.customer.type)) {
    // SOCIAL bundles are a hotspot-customer product (FR-PRD-SOCIAL): besides
    // HOTSPOT-typed customers, the hotspot walk-in account (HFX-C-HOTSPOT,
    // typed COMMUNITY by provisioning) is the hotspot population and passes.
    const isWalkin = service.account.customer.code === HOTSPOT_WALKIN_CUSTOMER_CODE;
    if (!(product.category === "SOCIAL" && isWalkin)) {
      throw new SubError("CATEGORY_MISMATCH", `Product restricted to ${cat.join("/")} customers`);
    }
  }
  const locs = JSON.parse(product.allowedLocations || "[]") as string[];
  // Sweep round 3: a customer with NO area on file used to pass every
  // location-restricted product (the `area &&` guard skipped the check
  // entirely). Unknown location = ineligible for a location-restricted plan.
  if (locs.length > 0 && !locs.includes(service.account.customer.area ?? "")) {
    throw new SubError("LOCATION_RESTRICTED", `Product not available in ${service.account.customer.area ?? "your area"} — update your area in the app to check eligibility`);
  }
}

/**
 * Purchase a subscription. Source of value:
 *  - WALLET: atomic full debit now, immediate activation (or scheduled)
 *  - ADMIN_GRANT / COMPLIMENTARY: no debit
 *  - VOUCHER: handled by redeemVoucher() (voucher.ts) which calls this with source VOUCHER
 *  - PAYMENT: creates PENDING_PAYMENT; wallet funding never auto-activates (BR-007)
 */
export async function purchaseSubscription(opts: {
  serviceId: string;
  productId: string;
  activationMode: "NOW" | "SCHEDULED";
  scheduledActivationTime?: Date;
  autoRenew?: boolean;
  source?: "WALLET" | "PAYMENT" | "VOUCHER" | "ADMIN_GRANT" | "COMPLIMENTARY";
  actor?: SessionUser | null;
  correlationId?: string;
}): Promise<{ subscriptionId: string; reference: string; status: SubStatus }> {
  const correlation = opts.correlationId ?? newCorrelationId("sub");
  const [product, service] = await Promise.all([
    db.product.findUnique({ where: { id: opts.productId } }),
    db.service.findUnique({ where: { id: opts.serviceId }, include: { account: { include: { customer: true, wallet: true } } } }),
  ]);
  if (!product) throw new SubError("PRODUCT_NOT_FOUND", "Product not found", 404);
  if (!service) throw new SubError("SERVICE_NOT_FOUND", "Service not found", 404);
  await checkEligibility(opts.productId, opts.serviceId);

  const source = opts.source ?? "WALLET";
  const now = new Date();
  const scheduled = opts.activationMode === "SCHEDULED";
  if (scheduled && !opts.scheduledActivationTime) {
    throw new SubError("SCHEDULED_TIME_REQUIRED", "Scheduled activation requires a timestamp (FR-SUB-005)");
  }
  if (scheduled && opts.scheduledActivationTime && opts.scheduledActivationTime < now) {
    throw new SubError("SCHEDULED_TIME_INVALID", "Scheduled activation time cannot be in the past (BR-006)");
  }

  // Free products activate immediately regardless of wallet
  const isFree = product.retailPrice === 0;

  // Reference allocation is collision-recovering: verification suites, seed
  // runs or a second server instance advance the shared HFX-SUB- sequence
  // independently of this process's cached counter, so the next purchase can
  // race them onto the unique constraint (P2002 -> raw 500 before the fix).
  // Retry through P2002 with a cache re-sync — same recovery pattern as
  // customer-auth, the voucher inventory upsert and RADIUS dedup — so the
  // customer gets a completed purchase, never a bare internal error.
  let sub: Awaited<ReturnType<typeof db.subscription.create>> | null = null;
  for (let attempt = 0; attempt < 5 && !sub; attempt++) {
    try {
      sub = await db.subscription.create({
        data: {
          reference: await newSubRef(),
          customerAccountId: service.customerAccountId,
          serviceId: service.id,
          productId: product.id,
          status: "DRAFT",
          source: source === "ADMIN_GRANT" && product.category === "COMPLIMENTARY" ? "COMPLIMENTARY" : source,
          autoRenew: opts.autoRenew ?? false,
          dataAllowanceMb: product.dataAllowanceMb,
          fupPolicyId: product.fupPolicyId,
          fupState: product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
          priceAtPurchase: product.retailPrice,
          speedSnapshotDl: product.downloadKbps,
          speedSnapshotUl: product.uploadKbps,
          scheduledActivationTime: scheduled ? opts.scheduledActivationTime : null,
        },
      });
    } catch (e) {
      if ((e as { code?: string })?.code !== "P2002") throw e;
      refSeq = null; // force newSubRef() to re-sync from the DB max
    }
  }
  if (!sub) throw new SubError("REF_EXHAUSTED", "Could not allocate a unique subscription reference", 500);

  // Sweep round 3 (orphan-DRAFT fix): the subscription row used to be created
  // BEFORE the wallet debit, so a lost debit race (INSUFFICIENT_FUNDS against a
  // concurrent spend) left a paid-looking DRAFT subscription + PURCHASED event
  // stranded forever. The money movement and its PURCHASED event now commit in
  // ONE transaction; a failure deletes the not-yet-live DRAFT row.
  if (source === "WALLET" && !isFree) {
    if (!service.account.wallet) {
      await db.subscription.deleteMany({ where: { id: sub.id, status: "DRAFT" } }).catch(() => { });
      throw new SubError("NO_WALLET", "Customer account has no wallet");
    }
    try {
      await db.$transaction(async (tx) => {
        // Atomic full debit or nothing (FR-WAL-007/008/009) — guarded decrement
        // + unique PUR-<ref> ledger row inside the same tx as the event.
        await debitWalletInTx(tx, {
          walletId: service.account.wallet!.id,
          amount: product.retailPrice,
          type: "PURCHASE",
          reference: `PUR-${sub.reference}`,
          note: `Subscription ${sub.reference} — ${product.name}`,
        });
        await tx.subscriptionEvent.create({
          data: { subscriptionId: sub.id, event: "PURCHASED", fromStatus: "DRAFT", toStatus: "DRAFT", actor: opts.actor?.name ?? "system", note: `${product.name} @ ₦${(product.retailPrice / 100).toFixed(0)}`, correlationId: correlation },
        });
      });
    } catch (err) {
      await db.subscription.deleteMany({ where: { id: sub.id, status: "DRAFT" } }).catch(() => { });
      throw err;
    }
  } else {
    await db.subscriptionEvent.create({
      data: { subscriptionId: sub.id, event: "PURCHASED", fromStatus: "DRAFT", toStatus: "DRAFT", actor: opts.actor?.name ?? "system", note: `${product.name} @ ₦${(product.retailPrice / 100).toFixed(0)}`, correlationId: correlation },
    });
  }

  if (scheduled) {
    await transition(sub.id, "DRAFT", "SCHEDULED", opts.actor?.name ?? "system", "Scheduled for future activation (BR-005/BR-006)", correlation);
    return { subscriptionId: sub.id, reference: sub.reference, status: "SCHEDULED" };
  }

  if (source === "PAYMENT") {
    await transition(sub.id, "DRAFT", "PENDING_PAYMENT", opts.actor?.name ?? "system", "Awaiting trusted payment confirmation (FR-PAY-003)", correlation);
    return { subscriptionId: sub.id, reference: sub.reference, status: "PENDING_PAYMENT" };
  }

  await activateSubscriptionInternal(sub.id, now, opts.actor ?? null, correlation);
  return { subscriptionId: sub.id, reference: sub.reference, status: "ACTIVE" };
}

/** Transition with validation + event + audit (validated by the subscription service, SRS 6.1). */
export async function transition(subId: string, expectedFrom: SubStatus | null, to: SubStatus, actor: string, note?: string, correlationId?: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const sub = await tx.subscription.findUnique({ where: { id: subId } });
    if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
    if (expectedFrom && sub.status !== expectedFrom) {
      throw new SubError("CONCURRENT_MODIFICATION", `Expected status ${expectedFrom}, found ${sub.status}`);
    }
    validateTransition(sub.status as SubStatus, to);
    // Status CAS and lifecycle event share one transaction. An event-write
    // failure rolls back the state transition rather than losing its history.
    const done = await tx.subscription.updateMany({ where: { id: subId, status: sub.status }, data: { status: to } });
    if (done.count !== 1) throw new SubError("CONCURRENT_MODIFICATION", `Subscription state changed concurrently — expected ${sub.status}`);
    await tx.subscriptionEvent.create({
      data: { subscriptionId: subId, event: `TO_${to}`, fromStatus: sub.status, toStatus: to, actor, note, correlationId },
    });
  });
}

/** Activation — idempotent, triggers provisioning workflow (FR-SUB-006/007/FR-SUB-018). */
export async function activateSubscriptionInternal(subId: string, activationTime: Date, actor: SessionUser | null, correlationId?: string): Promise<void> {
  const sub = await db.subscription.findUnique({
    where: { id: subId },
    include: { service: true, product: { include: { fupPolicy: true } } },
  });
  if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
  if (sub.status === "ACTIVE") return; // FR-SUB-007 idempotent

  if (sub.status === "SCHEDULED" || sub.status === "DRAFT" || sub.status === "PENDING_PAYMENT") {
    validateTransition(sub.status as SubStatus, "ACTIVE");
  } else if (sub.status !== "EXPIRED") {
    throw new SubError("INVALID_TRANSITION", `Cannot activate from ${sub.status}`);
  }

  const expiry = computeExpiry(sub.product, activationTime);
  // Guarded write (sweep round 3): a concurrent cancel during activation used
  // to be resurrected to ACTIVE by the unconditional write. The row must still
  // carry the status we validated; a lost race re-reads — if a concurrent
  // activation won, idempotent success; otherwise the state moved somewhere we
  // must not override.
  const activated = await db.$transaction(async (tx) => {
    const done = await tx.subscription.updateMany({
      where: { id: subId, status: sub.status },
      data: {
        status: "ACTIVE",
        activationTime,
        expiryTime: expiry,
        fupState: sub.product.fupPolicyId ? "NORMAL" : "NOT_APPLICABLE",
        renewalAttempts: 0,
      },
    });
    if (done.count !== 1) return false;
    // Lifecycle history is part of the state transition. If event persistence
    // fails, the ACTIVE write rolls back and the processor can safely retry.
    await tx.subscriptionEvent.create({
      data: { subscriptionId: subId, event: "ACTIVATED", fromStatus: sub.status, toStatus: "ACTIVE", actor: actor?.name ?? "system", note: `Valid until ${expiry.toISOString().slice(0, 10)}`, correlationId },
    });
    return true;
  });
  if (!activated) {
    const now = await db.subscription.findUnique({ where: { id: subId }, select: { status: true } });
    if (now?.status === "ACTIVE") return; // concurrent activation won — idempotent no-op
    throw new SubError("CONCURRENT_MODIFICATION", `Subscription state moved to ${now?.status ?? "?"} during activation`);
  }
  await audit({ actor, action: "SUBSCRIPTION_ACTIVATE", entityType: "Subscription", entityId: subId, before: { status: sub.status }, after: { status: "ACTIVE", expiry }, correlationId });

  // HotSpot service profiles are carried in the RADIUS Access-Accept on
  // each login. Other service types still dispatch so unsupported adapters
  // are recorded as FAILED rather than silently appearing provisioned.
  if (sub.service.type !== "HOTSPOT") {
    await dispatchEnforcement({
      subscriptionId: subId,
      nasDeviceId: sub.service.nasDeviceId,
      operation: "PROVISION",
      adapter: "MIKROTIK_API",
      serviceType: sub.service.type,
      downloadKbps: sub.product.downloadKbps,
      uploadKbps: sub.product.uploadKbps,
      networkIdentity: sub.service.networkIdentity,
      detail: `Apply ${sub.product.code} speed profile (${sub.product.downloadKbps ?? 0}/${sub.product.uploadKbps ?? 0} kbps) for ${sub.service.networkIdentity}`,
    });
  }
}

/** Public activate-now action (admin override for scheduled subs). */
export async function activateNow(subId: string, actor: SessionUser): Promise<void> {
  const sub = await db.subscription.findUnique({ where: { id: subId } });
  if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
  if (sub.status === "SCHEDULED") {
    // BR-006: future-dated cannot activate early without authorised override — this IS
    // the authorised path. Do NOT transition first: activateSubscriptionInternal already
    // validates SCHEDULED → ACTIVE and writes activationTime/expiryTime/fupState + the
    // PROVISION dispatch. A manual status-only transition made it early-return as
    // "idempotent" and the subscriber was left with expiryTime = null (no RADIUS auth).
  }
  await activateSubscriptionInternal(subId, new Date(), actor);
}

/** Renewal — debit, rollover, subscription state and lifecycle event commit atomically. */
export async function renewSubscription(subId: string, actor: SessionUser | null, opts?: { correlationId?: string; skipEligibility?: boolean; idempotencyKey?: string; expectedExpiryTime?: Date | null }): Promise<{ renewed: boolean; newExpiry: Date | null; reason?: string }> {
  const idempotencyKey = opts?.idempotencyKey?.trim();
  if (idempotencyKey && (idempotencyKey.length < 16 || idempotencyKey.length > 128)) {
    throw new SubError("INVALID_IDEMPOTENCY_KEY", "Renewal idempotency key must be 16-128 characters");
  }
  const idempotencyHash = idempotencyKey
    ? createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32)
    : null;
  const correlation = idempotencyHash ? `renew-request-${idempotencyHash}` : (opts?.correlationId ?? newCorrelationId("ren"));
  const sub = await db.subscription.findUnique({
    where: { id: subId },
    include: { product: true, account: { include: { wallet: true } }, service: true },
  });
  if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
  if (opts?.expectedExpiryTime !== undefined) {
    const expected = opts.expectedExpiryTime?.getTime() ?? null;
    const actual = sub.expiryTime?.getTime() ?? null;
    if (actual !== expected) {
      if (sub.lastRenewalAt && sub.expiryTime && (expected === null || sub.expiryTime.getTime() > expected)) {
        return { renewed: true, newExpiry: sub.expiryTime, reason: "ALREADY_RENEWED" };
      }
      throw new SubError("CONCURRENT_MODIFICATION", "Subscription expiry changed since the renewal was requested; reload before starting another cycle");
    }
  }
  if (idempotencyHash) {
    const priorEvent = await db.subscriptionEvent.findFirst({
      where: { subscriptionId: subId, event: "RENEWAL_SUCCESS", correlationId: correlation },
      select: { id: true },
    });
    if (priorEvent) {
      const current = await db.subscription.findUnique({ where: { id: subId }, select: { expiryTime: true } });
      return { renewed: true, newExpiry: current?.expiryTime ?? null, reason: "ALREADY_RENEWED" };
    }
  }
  if (!["ACTIVE", "EXPIRED"].includes(sub.status)) {
    throw new SubError("NOT_RENEWABLE", `Subscription in status ${sub.status} cannot be renewed`);
  }
  if (!opts?.skipEligibility) await checkEligibility(sub.productId, sub.serviceId);

  const now = new Date();
  // Processor renewals use the expired cycle as a stable reference. Manual
  // requests override it with a hash of the caller's stable idempotency key.
  const base = sub.expiryTime && sub.expiryTime > now && sub.status === "ACTIVE"
    ? sub.expiryTime
    : now;
  const cycleAnchor = sub.status === "ACTIVE" && sub.expiryTime && sub.expiryTime > now
    ? sub.expiryTime.getTime()
    : (sub.expiryTime?.getTime() ?? sub.createdAt.getTime());
  // Manual requests carry a stable request key across retries, even after
  // the first commit advances expiryTime. Processor renewals remain cycle-anchored.
  const renewRef = idempotencyHash
    ? `REN-${sub.reference}-REQ-${idempotencyHash}`
    : `REN-${sub.reference}-${cycleAnchor}`;
  const isFree = sub.priceAtPurchase === 0;
  if (!isFree && !sub.account.wallet) throw new SubError("NO_WALLET", "Customer account has no wallet");

  const newExpiry = computeExpiry(sub.product, base);
  try {
    await db.$transaction(async (tx) => {
      if (!isFree && sub.account.wallet) {
        const debit = await debitWalletInTx(tx, {
          walletId: sub.account.wallet.id,
          amount: sub.priceAtPurchase,
          type: "RENEWAL",
          reference: renewRef,
          note: `Renewal ${sub.reference} — ${sub.product.name}`,
        });
        await auditInTx(tx, {
          actor: actor ?? null,
          action: "WALLET_RENEWAL",
          entityType: "Wallet",
          entityId: sub.account.wallet.id,
          after: { amount: sub.priceAtPurchase, type: "RENEWAL", reference: renewRef, balanceAfter: debit.balanceAfter },
          correlationId: correlation,
        });
      }

      const banked = await bankCycleRollover({
        subscriptionId: subId,
        boundary: base,
        trigger: "RENEWAL",
        actor: actor?.name ?? "renewal-processor",
        correlationId: correlation,
        tx,
      });

      const done = await tx.subscription.updateMany({
        where: { id: subId, status: { in: ["ACTIVE", "EXPIRED"] }, expiryTime: sub.expiryTime },
        data: {
          status: "ACTIVE", expiryTime: newExpiry, lastRenewalAt: now, renewalAttempts: 0,
          nextRenewalAttemptAt: null, graceUntilAt: null,
          fupState: sub.fupState === "RESTRICTED" ? "RESTRICTED" : sub.fupState,
          dataUsedMb: 0, downloadUsedMb: 0, uploadUsedMb: 0,
        },
      });
      if (done.count !== 1) throw new SubError("CONCURRENT_MODIFICATION", "Subscription changed during renewal; transaction rolled back");
      await tx.subscriptionEvent.create({
        data: {
          subscriptionId: subId, event: "RENEWAL_SUCCESS", fromStatus: sub.status,
          toStatus: "ACTIVE", actor: actor?.name ?? "renewal-processor",
          note: `Extended to ${newExpiry.toISOString().slice(0, 10)}${isFree ? " (free product)" : ""}${banked.bankedMb > 0 ? ` · rollover +${Math.round(banked.bankedMb)} MB (grace until ${banked.rolloverExpiresAt?.toISOString().slice(0, 16).replace("T", " ")} UTC)` : ""}`,
          correlationId: correlation,
        },
      });
      await auditInTx(tx, {
        actor: actor ?? null,
        action: "SUBSCRIPTION_RENEW",
        entityType: "Subscription",
        entityId: subId,
        before: { status: sub.status, expiryTime: sub.expiryTime },
        after: { status: "ACTIVE", newExpiry, renewalReference: renewRef },
        correlationId: correlation,
      });
      return banked;
    });
  } catch (err) {
    // The event is committed in the same transaction as the debit and expiry
    // extension. It is therefore the authoritative replay marker for manual
    // request keys, including a retry that starts after expiryTime advanced.
    if (idempotencyHash) {
      const priorEvent = await db.subscriptionEvent.findFirst({
        where: { subscriptionId: subId, event: "RENEWAL_SUCCESS", correlationId: correlation },
        select: { id: true },
      });
      if (priorEvent) {
        const current = await db.subscription.findUnique({ where: { id: subId }, select: { expiryTime: true } });
        return { renewed: true, newExpiry: current?.expiryTime ?? null, reason: "ALREADY_RENEWED" };
      }
    }
    if (opts?.expectedExpiryTime !== undefined) {
      const current = await db.subscription.findUnique({
        where: { id: subId }, select: { expiryTime: true, lastRenewalAt: true },
      });
      const expected = opts.expectedExpiryTime?.getTime() ?? null;
      if (current?.lastRenewalAt && current.expiryTime && (expected === null || current.expiryTime.getTime() > expected)) {
        return { renewed: true, newExpiry: current.expiryTime, reason: "ALREADY_RENEWED" };
      }
    }
    if (err instanceof WalletError && err.code === "INSUFFICIENT_FUNDS") {
      const [retryMin, maxAttempts, graceHours] = await Promise.all([
        getNumberSetting("renewal_retry_minutes", 120),
        getNumberSetting("renewal_max_attempts", 3),
        getNumberSetting("grace_period_hours", 24),
      ]);
      const attempts = sub.renewalAttempts + 1;
      const limit = Math.max(sub.maxRenewalAttempts, maxAttempts);
      const exhausted = attempts >= limit;
      const nextAttempt = new Date(Date.now() + retryMin * 60000);
      await db.$transaction(async (tx) => {
        await tx.subscription.update({
          where: { id: subId },
          data: {
            renewalAttempts: attempts,
            nextRenewalAttemptAt: exhausted ? null : nextAttempt,
            graceUntilAt: sub.status === "EXPIRED" ? new Date(Date.now() + graceHours * 36e5) : sub.graceUntilAt,
            ...(exhausted ? { autoRenew: false } : {}),
          },
        });
        await tx.subscriptionEvent.create({
          data: {
            subscriptionId: subId, event: "RENEWAL_FAILED", fromStatus: sub.status, toStatus: sub.status,
            actor: actor?.name ?? "renewal-processor",
            note: exhausted
              ? `Insufficient funds — retry limit reached (attempt ${attempts}/${limit}), auto-renew suspended (FR-REN-010)`
              : `Insufficient funds — next retry ${nextAttempt.toISOString().slice(0, 16).replace("T", " ")} UTC (FR-REN-010)`,
            correlationId: correlation,
          },
        });
      });
      await notifyAccount({
        customerAccountId: sub.customerAccountId,
        title: "Auto-renewal needs funding",
        body: `Your ${sub.product.name} renewal requires ₦${(sub.priceAtPurchase / 100).toFixed(0)} but your wallet balance is lower. Fund your wallet to keep your service active.`,
        template: "RENEWAL_FAILED",
        relatedType: "SUBSCRIPTION", relatedId: subId,
        dedupeKey: `REN-FAIL-${subId}-${new Date().toISOString().slice(0, 10)}`,
        channels: ["IN_APP", "EMAIL"],
      });
      return { renewed: false, newExpiry: null, reason: "INSUFFICIENT_FUNDS" };
    }
    const isDuplicateLedgerReference =
      (err instanceof WalletError && err.code === "DUPLICATE_REFERENCE") ||
      (typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "P2002");
    if (isDuplicateLedgerReference) {
      // Under a true concurrent insert race PostgreSQL can surface P2002 instead
      // of our preflight WalletError. Confirm the exact deterministic ledger key
      // before treating it as an idempotent replay.
      const duplicateLedger = !isFree
        ? await db.walletLedger.findUnique({ where: { reference: renewRef }, select: { id: true } })
        : null;
      const after = await db.subscription.findUnique({ where: { id: subId } });
      if (duplicateLedger && after?.lastRenewalAt && after.expiryTime && after.expiryTime > (sub.expiryTime ?? new Date(0))) {
        return { renewed: true, newExpiry: after.expiryTime, reason: "ALREADY_RENEWED" };
      }
      throw new SubError("CONCURRENT_MODIFICATION", "A renewal for this cycle is already committed or being processed; reconcile before retrying");
    }
    if (err instanceof SubError) throw err;
    throw err;
  }

  // Post-commit side effects must never make a committed renewal look failed:
  // the processor may retry a thrown call and charge the next cycle.
  await notifyAccount({
    customerAccountId: sub.customerAccountId,
    title: "Subscription renewed",
    body: `Your ${sub.product.name} plan is active until ${newExpiry.toISOString().slice(0, 10)}.`,
    template: "RENEWAL_SUCCESS",
    relatedType: "SUBSCRIPTION", relatedId: subId,
    dedupeKey: `REN-OK-${subId}-${newExpiry.getTime()}`,
  }).catch((error) => logEvent("warn", "billing", "subscription.renewal_notification_failed", {
    correlationId: correlation,
    errorName: error instanceof Error ? error.name : "UnknownError",
  }));
  return { renewed: true, newExpiry };
}

export async function suspendSubscription(subId: string, actor: SessionUser, reason: string): Promise<void> {
  await transition(subId, "ACTIVE", "SUSPENDED", actor.name, reason);
  const sub = await db.subscription.findUnique({ where: { id: subId }, include: { service: true } });
  if (sub?.service) {
    const sessions = await db.radiusSession.findMany({
      where: { subscriptionId: subId, status: "ACTIVE" },
      select: { username: true, nasDeviceId: true, acctSessionId: true },
    });
    // A suspended subscription is already rejected on the next authorization.
    // Disconnect only live sessions, scoped to their real NAS session IDs.
    await Promise.all(sessions.map((session) => dispatchEnforcement({
      subscriptionId: subId, nasDeviceId: session.nasDeviceId, operation: "DISCONNECT",
      adapter: "RADIUS_COA", radiusUserName: session.username, acctSessionId: session.acctSessionId,
      networkIdentity: sub.service.networkIdentity,
      detail: `Suspend live session ${session.username}: ${reason}`,
    })));
  }
  await audit({ actor, action: "SUBSCRIPTION_SUSPEND", entityType: "Subscription", entityId: subId, after: { reason } });
}

export async function reactivateSubscription(subId: string, actor: SessionUser): Promise<void> {
  const sub = await db.subscription.findUnique({ where: { id: subId }, include: { service: true, product: true } });
  if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
  if (sub.expiryTime && sub.expiryTime < new Date()) {
    throw new SubError("EXPIRED_ALREADY", "Subscription already past expiry — renew instead of reactivating");
  }
  await transition(subId, "SUSPENDED", "ACTIVE", actor.name, "Reactivated by administrator");
  // HotSpot is shaped by Access-Accept on the next login. Other service
  // types are dispatched so the gateway can record unsupported adapters.
  if (sub.service.type !== "HOTSPOT") {
    await dispatchEnforcement({
      subscriptionId: subId, nasDeviceId: sub.service.nasDeviceId, operation: "PROVISION",
      adapter: "MIKROTIK_API", serviceType: sub.service.type,
      downloadKbps: sub.product.downloadKbps, uploadKbps: sub.product.uploadKbps,
      networkIdentity: sub.service.networkIdentity,
      detail: `Restore ${sub.product.code} profile for ${sub.service.networkIdentity}`,
    });
  }
}

export async function cancelSubscription(subId: string, actor: SessionUser, reason: string): Promise<void> {
  const sub = await db.subscription.findUnique({ where: { id: subId } });
  if (!sub) throw new SubError("NOT_FOUND", "Subscription not found", 404);
  await transition(subId, sub.status as SubStatus, "CANCELLED", actor.name, reason);
  await audit({ actor, action: "SUBSCRIPTION_CANCEL", entityType: "Subscription", entityId: subId, before: { status: sub.status }, after: { reason } });
}

// ============================================================
// Background processors (idempotent, safe against duplicate execution)
// ============================================================

export async function runActivationProcessor(correlationId?: string): Promise<{ activated: number }> {
  const corr = correlationId ?? newCorrelationId("act-proc");
  const due = await db.subscription.findMany({
    where: { status: "SCHEDULED", scheduledActivationTime: { lte: new Date() } },
    take: 50,
  });
  let activated = 0;
  for (const sub of due) {
    try {
      await activateSubscriptionInternal(sub.id, new Date(), null, corr);
      activated++;
    } catch (e) {
      await db.subscriptionEvent.create({
        data: { subscriptionId: sub.id, event: "ACTIVATION_FAILED", fromStatus: sub.status, toStatus: sub.status, actor: "activation-processor", note: e instanceof Error ? e.message : "unknown", correlationId: corr },
      });
    }
  }
  if (due.length) await audit({ actor: null, action: "PROCESSOR_ACTIVATION_RUN", entityType: "System", entityId: "activation-processor", after: { due: due.length, activated }, correlationId: corr });
  return { activated };
}

/** FR-REN-003..006: identify subscriptions approaching expiry, verify funds, full-or-nothing debit.
 *  FR-REN-010/011: honours the retry schedule (nextRenewalAttemptAt) and runs a second pass
 *  over expired-but-grace subscriptions whose retries have not been exhausted. */
export async function runRenewalProcessor(correlationId?: string): Promise<{ attempted: number; renewed: number; failed: number }> {
  const corr = correlationId ?? newCorrelationId("ren-proc");
  const now = new Date();
  const horizon = new Date(Date.now() + 3 * 864e5); // renew within 3 days of expiry
  const due = await db.subscription.findMany({
    where: {
      status: "ACTIVE", autoRenew: true, expiryTime: { lte: horizon, gte: now },
      OR: [{ nextRenewalAttemptAt: null }, { nextRenewalAttemptAt: { lte: now } }],
    },
    take: 50,
  });
  let renewed = 0, failed = 0, attempted = 0;
  const processOne = async (sub: { id: string; reference: string }) => {
    attempted++;
    try {
      const result = await renewSubscription(sub.id, null, { correlationId: corr });
      if (result.renewed) renewed++; else failed++;
    } catch (error) {
      // A bad record or transient provider/database error must not abort the
      // remaining renewal batch or prevent later processor stages from running.
      failed++;
      logEvent("error", "billing", "subscription.renewal_failed", {
        correlationId: corr,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  };
  for (const sub of due) await processOne(sub);
  // Grace pass: expired auto-renew subscriptions inside their grace window retry on schedule
  const grace = await db.subscription.findMany({
    where: {
      status: "EXPIRED", autoRenew: true, graceUntilAt: { gt: now },
      nextRenewalAttemptAt: { lte: now },
    },
    take: 50,
  });
  for (const sub of grace) {
    if (sub.renewalAttempts >= sub.maxRenewalAttempts) continue;
    await processOne(sub);
  }
  if (attempted) await audit({ actor: null, action: "PROCESSOR_RENEWAL_RUN", entityType: "System", entityId: "renewal-processor", after: { attempted, renewed, failed, graceRetries: grace.length }, correlationId: corr });
  return { attempted, renewed, failed };
}

export async function runExpiryProcessor(correlationId?: string): Promise<{ expired: number }> {
  const corr = correlationId ?? newCorrelationId("exp-proc");
  const overdue = await db.subscription.findMany({
    where: { status: "ACTIVE", expiryTime: { lt: new Date() } },
    take: 100,
  });
  const graceHours = await getNumberSetting("grace_period_hours", 24);
  for (const sub of overdue) {
    // Guarded terminal write (sweep round 3): the plain update could overwrite a
    // concurrent CANCELLED (terminal) back to EXPIRED, from which renewal re-
    // activated it. Only a still-ACTIVE subscription expires; a lost race skips
    // the rollover/event/notification cascade for that row this pass.
    const done = await db.subscription.updateMany({
      where: { id: sub.id, status: "ACTIVE" },
      data: {
        status: "EXPIRED",
        // FR-REN-011: auto-renew subscriptions get a grace window — the renewal
        // processor keeps retrying (throttled access) until grace elapses.
        graceUntilAt: sub.autoRenew ? new Date(Date.now() + graceHours * 36e5) : null,
        nextRenewalAttemptAt: sub.autoRenew ? new Date() : null,
      },
    });
    if (done.count === 0) continue;
    // Data rollover: bank the lapsed cycle's unused paid data so a renewal inside the
    // configurable grace window inherits it (free/promotional/unlimited/bonus/
    // complimentary/reward plans, bundles and allocations are excluded in the engine).
    await bankCycleRollover({
      subscriptionId: sub.id,
      boundary: sub.expiryTime ?? new Date(),
      trigger: "EXPIRY",
      actor: "expiry-processor",
      correlationId: corr,
    }).catch(() => { /* banking is best-effort — expiry must always proceed */ });
    await db.subscriptionEvent.create({
      data: { subscriptionId: sub.id, event: "TO_EXPIRED", fromStatus: "ACTIVE", toStatus: "EXPIRED", actor: "expiry-processor", note: sub.autoRenew ? `Validity elapsed — ${graceHours}h renewal grace opened (FR-REN-011)` : "Validity elapsed", correlationId: corr },
    });
    await notifyAccount({
      customerAccountId: sub.customerAccountId,
      title: sub.autoRenew ? "Subscription expired — renewal grace active" : "Subscription expired",
      body: sub.autoRenew
        ? `Your plan has expired. Auto-renewal will keep retrying for the next ${graceHours} hours — fund your wallet to restore full speed without reactivation.`
        : "Your plan has expired. Fund your wallet or redeem a voucher to reactivate the service.",
      template: "SUBSCRIPTION_EXPIRED",
      relatedType: "SUBSCRIPTION", relatedId: sub.id,
      dedupeKey: `SUB-EXP-${sub.id}-${new Date().toISOString().slice(0, 10)}`,
    }).catch(() => { /* notification is best-effort */ });
  }
  if (overdue.length) await audit({ actor: null, action: "PROCESSOR_EXPIRY_RUN", entityType: "System", entityId: "expiry-processor", after: { expired: overdue.length }, correlationId: corr });
  return { expired: overdue.length };
}
