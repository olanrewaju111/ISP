// POST /api/payments/refund — durable, idempotent refund lifecycle.
// Provider submission is never treated as settlement. ORIGINAL_METHOD refunds
// retain their reservation until independently reconciled as CONFIRMED/FAILED.
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@/lib/prisma-client";
import { requirePermission, handle, ok, ApiError, money2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { auditInTx, audit, newCorrelationId } from "@/lib/audit";
import { getAdapter } from "@/lib/payments";
import { creditWalletInTx, debitWalletInTx, WalletError, notifyAccount } from "@/lib/wallet";
import { remainingRefundableKobo, refundDispatchClaimable } from "@/lib/payments/refund-lifecycle";
import { safeRefundOutcomeReason } from "@/lib/payment-errors";

const MAX_KOBO = 2_147_483_647;
function eventData(refundId: string, eventType: string, actorId: string | null, source: string, detail?: string, providerRef?: string) {
  return { refundId, eventType, actorId, source, detail: detail?.slice(0, 500) ?? null, providerRef: providerRef ?? null };
}

async function syncRefundedPaymentStatus(tx: Prisma.TransactionClient, paymentId: string): Promise<void> {
  // The amount increment is atomic, but a plain read-then-write status update
  // can still regress REFUNDED to SUCCESSFUL when partial refunds reconcile
  // concurrently. CAS the exact aggregate observed and retry on a newer total.
  for (let attempt = 0; attempt < 5; attempt++) {
    const totals = await tx.payment.findUnique({
      where: { id: paymentId },
      select: { status: true, refundedAmount: true, capturedAmount: true, amount: true },
    });
    if (!totals) throw new ApiError("NOT_FOUND", "Payment disappeared during refund status synchronization", 404);
    const nextStatus = totals.refundedAmount >= (totals.capturedAmount ?? totals.amount)
      ? "REFUNDED"
      : totals.status === "FAILED" ? "FAILED" : "SUCCESSFUL";
    const changed = await tx.payment.updateMany({
      where: { id: paymentId, status: totals.status, refundedAmount: totals.refundedAmount },
      data: { status: nextStatus },
    });
    if (changed.count === 1) return;
  }
  throw new ApiError("REFUND_STATUS_CONFLICT", "Payment refund totals changed repeatedly; retry reconciliation", 409);
}

function refundPayload(refund: {
  id: string; reference: string; amount: number; currency: string; destination: string;
  status: string; provider: string; providerRef: string | null; reason: string;
  failureReason: string | null; manualReference: string | null; reconciliationNote: string | null;
  createdAt: Date; submittedAt: Date | null; confirmedAt: Date | null; reconciledAt: Date | null;
  events?: { eventType: string; source: string; detail: string | null; providerRef: string | null; createdAt: Date }[];
}) {
  return {
    id: refund.id, reference: refund.reference, amountNaira: refund.amount / 100,
    currency: refund.currency, destination: refund.destination, status: refund.status,
    provider: refund.provider, providerRef: refund.providerRef, reason: refund.reason,
    failureReason: refund.failureReason, manualReference: refund.manualReference,
    reconciliationNote: refund.reconciliationNote, createdAt: refund.createdAt.toISOString(),
    submittedAt: refund.submittedAt?.toISOString() ?? null,
    confirmedAt: refund.confirmedAt?.toISOString() ?? null,
    reconciledAt: refund.reconciledAt?.toISOString() ?? null,
    events: refund.events?.map((event) => ({
      eventType: event.eventType, source: event.source, detail: event.detail,
      providerRef: event.providerRef, createdAt: event.createdAt.toISOString(),
    })) ?? [],
  };
}


/**
 * Dispatch a provider-backed refund only while it is still PENDING and has no
 * dispatch timestamp. This is deliberately callable from an idempotent retry:
 * a process may die after creating the reservation but before claiming the
 * external request. Once claimed, the row moves to UNKNOWN before network I/O,
 * so a crash or timeout can never cause an automatic duplicate provider call.
 */
async function dispatchPendingProviderRefund(refundId: string, actorId: string, correlationId = newCorrelationId("refund")) {
  const claim = await db.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({
      where: { id: refundId },
      include: { payment: true, events: { orderBy: { createdAt: "asc" } } },
    });
    if (!refund) return null;
    const providerRef = refund.providerRef ?? refund.payment.providerRef;
    if (
      refund.destination !== "ORIGINAL_METHOD" ||
      refund.provider !== "FLUTTERWAVE" ||
      !providerRef ||
      !refundDispatchClaimable(refund.status, refund.submittedAt)
    ) return { claimed: false, refund };

    const claimed = await tx.refund.updateMany({
      where: { id: refund.id, status: "PENDING", submittedAt: null },
      data: { status: "UNKNOWN", submittedAt: new Date() },
    });
    if (claimed.count === 1) {
      await tx.refundEvent.create({
        data: eventData(refund.id, "PROVIDER_DISPATCH_CLAIMED", actorId, "FLUTTERWAVE", "At-most-once provider dispatch claimed"),
      });
    }
    const current = await tx.refund.findUnique({
      where: { id: refund.id },
      include: { payment: true, events: { orderBy: { createdAt: "asc" } } },
    });
    return { claimed: claimed.count === 1, refund: current ?? refund };
  });
  if (!claim) return null;
  if (!claim.claimed) return claim.refund;

  const refund = claim.refund;
  const providerRef = refund.providerRef ?? refund.payment.providerRef;
  let outcome: { status: "SUBMITTED" | "REJECTED" | "UNKNOWN"; providerRef?: string; reason?: string };
  try {
    const adapter = getAdapter(refund.provider);
    if (!adapter.refundTransaction || !adapter.isConfigured()) {
      outcome = { status: "REJECTED", reason: "Provider refund rail is unavailable" };
    } else {
      outcome = await adapter.refundTransaction(providerRef!, refund.amount, { correlationId, operation: "refund" });
    }
  } catch {
    outcome = { status: "UNKNOWN", reason: "Provider refund outcome is unknown; reconciliation is required" };
  }

  const safeReason = safeRefundOutcomeReason(outcome.status);
  await db.$transaction(async (tx) => {
    const current = await tx.refund.findUnique({ where: { id: refund.id } });
    if (!current || current.status !== "UNKNOWN") return;
    if (outcome.status === "REJECTED") {
      const failed = await tx.refund.updateMany({
        where: { id: current.id, status: "UNKNOWN" },
        data: { status: "FAILED", failureReason: safeReason },
      });
      if (failed.count !== 1) return;
      const released = await tx.payment.updateMany({
        where: { id: current.paymentId, refundReservedAmount: { gte: current.amount } },
        data: { refundReservedAmount: { decrement: current.amount } },
      });
      if (released.count !== 1) throw new Error("REFUND_RESERVATION_MISMATCH");
      const reversal = await tx.walletLedger.findUnique({ where: { reference: `REV-${current.reference}` } });
      if (reversal) {
        const restored = await creditWalletInTx(tx, {
          walletId: reversal.walletId,
          amount: current.amount,
          type: "REVERSAL",
          reference: `RESTORE-${current.reference}`,
          note: `Restore wallet funds after rejected refund ${current.reference}`,
        });
        await tx.refundEvent.create({
          data: eventData(current.id, "WALLET_FUNDS_RESTORED", actorId, "WALLET_LEDGER", `Ledger RESTORE-${current.reference}; balanceAfter=${restored.balanceAfter}`),
        });
      }
      await tx.refundEvent.create({
        data: eventData(current.id, "PROVIDER_REJECTED", actorId, "FLUTTERWAVE", safeReason),
      });
      return;
    }

    const nextStatus = outcome.status === "SUBMITTED" ? "SUBMITTED" : "UNKNOWN";
    const changed = await tx.refund.updateMany({
      where: { id: current.id, status: "UNKNOWN" },
      data: {
        status: nextStatus,
        providerRef: outcome.providerRef ?? current.providerRef,
        submittedAt: outcome.status === "SUBMITTED" ? new Date() : null,
        failureReason: outcome.status === "UNKNOWN" ? safeReason : null,
      },
    });
    if (changed.count !== 1) return;
    await tx.refundEvent.create({
      data: eventData(
        current.id,
        outcome.status === "SUBMITTED" ? "PROVIDER_SUBMITTED" : "PROVIDER_OUTCOME_UNKNOWN",
        actorId,
        "FLUTTERWAVE",
        safeReason,
        outcome.providerRef,
      ),
    });
  });

  return db.refund.findUnique({
    where: { id: refund.id },
    include: { events: { orderBy: { createdAt: "asc" } } },
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.refund");
    let body: Record<string, unknown>;
    try { body = await req.json() as Record<string, unknown>; }
    catch { throw new ApiError("VALIDATION", "Request body must be valid JSON", 400); }

    const paymentId = typeof body.paymentId === "string" ? body.paymentId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const destination = body.destination === "WALLET" || body.destination === "ORIGINAL_METHOD" ? body.destination : null;
    const idempotencyKey = (req.headers.get("idempotency-key") ?? (typeof body.idempotencyKey === "string" ? body.idempotencyKey : "")).trim();
    if (!paymentId || paymentId.length > 64) throw new ApiError("VALIDATION", "A valid paymentId is required");
    if (!destination) throw new ApiError("VALIDATION", "destination must be WALLET or ORIGINAL_METHOD");
    if (!idempotencyKey || idempotencyKey.length < 16 || idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
      throw new ApiError("VALIDATION", "A stable 16-128 character idempotency key is required");
    }
    if (!reason || reason.length > 500) throw new ApiError("VALIDATION", "A refund reason of 1-500 characters is required");

    const payment = await db.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new ApiError("NOT_FOUND", "Payment not found", 404);
    const idem = `refund:${payment.id}:${idempotencyKey}`;
    const existing = await db.refund.findUnique({ where: { idempotencyKey: idem }, include: { events: { orderBy: { createdAt: "asc" } } } });
    if (existing) {
      if (existing.paymentId !== payment.id) {
        throw new ApiError("IDEMPOTENCY_CONFLICT", "This idempotency key is already assigned to a different payment", 409);
      }
      // Recover the narrow crash window: a durable PENDING refund with no
      // submittedAt has reserved funds but has not yet claimed provider I/O.
      const recovered = await dispatchPendingProviderRefund(existing.id, user.userId);
      const current = recovered ?? existing;
      if (current.status !== existing.status) {
        await audit({
          actor: user, action: "PAYMENT_REFUND_DISPATCH_RECOVERED", entityType: "Refund", entityId: existing.id,
          before: { status: existing.status },
          after: { status: current.status, reference: existing.reference, recoveredFromIdempotentRetry: true },
          source: "STAFF_API",
        }).catch(() => {});
        const notice = current.status === "SUBMITTED"
          ? { title: "Refund request submitted", body: "Your refund request was submitted to the provider; settlement is not yet confirmed.", template: "PAYMENT_REFUND_PENDING" }
          : current.status === "FAILED"
            ? { title: "Refund request failed", body: "The provider rejected the refund request. Reserved wallet funds have been restored where applicable.", template: "PAYMENT_REFUND_FAILED" }
            : { title: "Refund under review", body: "Your refund is awaiting provider reconciliation. The reserved amount remains protected.", template: "PAYMENT_REFUND_PENDING" };
        await notifyAccount({
          customerAccountId: payment.customerAccountId, title: notice.title, body: notice.body,
          template: notice.template, relatedType: "PAYMENT", relatedId: payment.id,
          dedupeKey: existing.reference, channels: ["IN_APP", "EMAIL"],
        }).catch(() => {});
      }
      return ok({
        refund: refundPayload(current),
        deduplicated: true,
        dispatchRecovered: current.status !== existing.status,
      });
    }

    const captured = payment.capturedAmount ?? (payment.status === "SUCCESSFUL" ? payment.amount : 0);
    const isCapturedMismatch = payment.status === "FAILED" && payment.capturedAmount !== null;
    if (payment.status !== "SUCCESSFUL" && !isCapturedMismatch) {
      throw new ApiError("INVALID_STATUS", "Only successful payments or verified captured-amount mismatches can be refunded", 409);
    }
    if (!Number.isSafeInteger(captured) || captured <= 0 || captured > MAX_KOBO) {
      throw new ApiError("CAPTURE_NOT_VERIFIED", "No valid captured amount is recorded; manual provider reconciliation is required", 409);
    }

    const availableCapture = remainingRefundableKobo(captured, payment.refundedAmount, payment.refundReservedAmount);
    if (availableCapture === null) throw new ApiError("REFUND_TOTALS_INVALID", "Refund totals exceed or invalidate the captured amount", 409);
    const amount = body.amountNaira === undefined ? availableCapture : money2dp(body.amountNaira);
    if (amount === null || !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_KOBO) {
      throw new ApiError("VALIDATION", "Refund amount must be a positive amount with at most 2 decimal places");
    }
    const isPortalSale = payment.purpose.startsWith("VOUCHER_PURCHASE:");
    const remainingCapture = availableCapture;
    if ((isPortalSale || isCapturedMismatch) && (destination !== "ORIGINAL_METHOD" || amount !== remainingCapture)) {
      throw new ApiError("INVALID_FULL_REFUND", "Portal sales and captured-amount mismatches require a full remaining refund to the original payment method", 409);
    }
    const funding = isPortalSale || isCapturedMismatch ? null : await db.walletLedger.findUnique({ where: { reference: `FUND-${payment.reference}` } });
    if (!isPortalSale && !isCapturedMismatch && (!funding || funding.type !== "FUNDING" || funding.direction !== "CREDIT" || funding.amount !== payment.amount || funding.status !== "COMMITTED")) {
      throw new ApiError("SETTLEMENT_LEDGER_INTEGRITY", "A matching committed funding ledger is required for this payment refund", 409);
    }
    if (destination === "WALLET") {
      if (isPortalSale || isCapturedMismatch) throw new ApiError("INVALID_DESTINATION", "Portal sales and captured-amount mismatches must be refunded to the original payment method", 409);
      if (!funding?.walletId) throw new ApiError("NO_WALLET", "Payment funding ledger is not linked to a wallet", 409);
    }
    if (destination === "ORIGINAL_METHOD" && !isPortalSale && !isCapturedMismatch && !funding?.walletId) {
      throw new ApiError("NO_WALLET", "Original-method refund cannot safely reverse the wallet credit", 409);
    }

    const reference = `RFD-${randomBytes(12).toString("hex").toUpperCase()}`;
    const correlationId = `rfd-${randomBytes(8).toString("hex")}`;
    const provider = payment.provider;
    const providerCanSubmit = destination === "ORIGINAL_METHOD" && provider === "FLUTTERWAVE" && Boolean(payment.providerRef);

    let deduplicated = false;
    const created = await db.$transaction(async (tx) => {
      const current = await tx.payment.findUnique({ where: { id: payment.id } });
      const currentIsCapturedMismatch = current?.status === "FAILED" && current.capturedAmount !== null;
      if (!current || (current.status !== "SUCCESSFUL" && !currentIsCapturedMismatch)) throw new ApiError("INVALID_STATUS", "Payment is no longer refundable", 409);
      const currentCaptured = current.capturedAmount ?? current.amount;
      const refundCount = await tx.refund.count({ where: { paymentId: current.id } });
      if (refundCount >= 100) throw new ApiError("REFUND_LIMIT", "This payment has reached the 100-refund audit limit; escalate to finance operations", 409);
      const currentAvailable = remainingRefundableKobo(currentCaptured, current.refundedAmount, current.refundReservedAmount);
      if (currentAvailable === null || amount > currentAvailable) {
        throw new ApiError("REFUND_CAP_EXCEEDED", "Refund exceeds the remaining captured amount", 409);
      }
      // Compare-and-swap prevents concurrent requests from oversubscribing capture.
      const reserved = await tx.payment.updateMany({
        where: { id: current.id, status: current.status, refundedAmount: current.refundedAmount, refundReservedAmount: current.refundReservedAmount },
        data: { refundReservedAmount: { increment: amount } },
      });
      if (reserved.count !== 1) throw new ApiError("REFUND_CONFLICT", "Another refund changed this payment; retry with the same idempotency key", 409);

      const refund = await tx.refund.create({
        data: {
          reference, paymentId: current.id, idempotencyKey: idem, amount, currency: current.currency,
          destination, status: destination === "WALLET" ? "PENDING" : providerCanSubmit ? "PENDING" : "MANUAL_REVIEW",
          provider, providerRef: current.providerRef, reason, requestedBy: user.userId,
        },
      });
      await tx.refundEvent.create({ data: eventData(refund.id, "REQUESTED", user.userId, "STAFF_API", reason, current.providerRef ?? undefined) });
      if (destination === "ORIGINAL_METHOD" && !isPortalSale && !isCapturedMismatch && funding?.walletId) {
        // Prevent a card/bank refund and the original wallet credit coexisting.
        // If the external refund later fails, reconciliation restores this debit.
        const reversal = await debitWalletInTx(tx, {
          walletId: funding.walletId, amount, type: "REVERSAL", countAsSpend: false,
          reference: `REV-${refund.reference}`,
          note: `Reserve wallet funds for original-method refund ${refund.reference}`,
        });
        await tx.refundEvent.create({ data: eventData(refund.id, "WALLET_FUNDS_RESERVED", user.userId, "WALLET_LEDGER", `Ledger REV-${refund.reference}; balanceAfter=${reversal.balanceAfter}`) });
      }
      if (destination === "WALLET") {
        const credit = await creditWalletInTx(tx, {
          walletId: funding!.walletId!, amount, type: "REFUND", reference: `REFUND-${refund.reference}`,
          note: `Refund of ${payment.reference}: ${reason}`,
        });
        await tx.payment.update({
          where: { id: current.id },
          data: { refundedAmount: { increment: amount }, refundReservedAmount: { decrement: amount } },
        });
        await syncRefundedPaymentStatus(tx, current.id);
        await tx.refund.update({ where: { id: refund.id }, data: { status: "CONFIRMED", confirmedAt: new Date() } });
        await tx.refundEvent.create({ data: eventData(refund.id, "WALLET_CREDITED", user.userId, "WALLET_LEDGER", `Ledger REFUND-${refund.reference}; balanceAfter=${credit.balanceAfter}`) });
      } else if (!providerCanSubmit) {
        await tx.refundEvent.create({ data: eventData(refund.id, "MANUAL_REVIEW_REQUIRED", user.userId, "STAFF_API", provider === "OPAY" ? "OPay refund must be completed and verified in the provider dashboard" : "No safe automated refund rail is configured; reconcile against provider evidence") });
      }
      await auditInTx(tx, {
        actor: user, action: "PAYMENT_REFUND_REQUESTED", entityType: "Refund", entityId: refund.id,
        after: { reference, paymentReference: current.reference, amount, destination, provider, status: destination === "WALLET" ? "CONFIRMED" : providerCanSubmit ? "PENDING" : "MANUAL_REVIEW" },
        source: "STAFF_API", correlationId,
      });
      return refund;
    }).catch(async (error) => {
      if (error instanceof WalletError) throw new ApiError(error.code, error.message, 409);
      // Concurrent requests with the same idempotency key may race the unique
      // insert or payment CAS. Return the committed winner; never dispatch twice.
      const winner = await db.refund.findUnique({
        where: { idempotencyKey: idem },
        include: { events: { orderBy: { createdAt: "asc" } } },
      });
      if (winner) {
        if (winner.paymentId !== payment.id) {
          throw new ApiError("IDEMPOTENCY_CONFLICT", "This idempotency key is already assigned to a different payment", 409);
        }
        deduplicated = true;
        return winner;
      }
      throw error;
    });

    if (deduplicated) return ok({ refund: refundPayload(created), deduplicated: true });
    let result = created;
    if (providerCanSubmit) {
      result = await dispatchPendingProviderRefund(created.id, user.userId, correlationId) ?? created;
    }

    await audit({
      actor: user, action: "PAYMENT_REFUND_LIFECYCLE", entityType: "Refund", entityId: created.id,
      after: { reference: created.reference, destination, status: result.status, amount, provider },
      source: "STAFF_API", correlationId,
    }).catch(() => {});
    const notice = result.status === "CONFIRMED"
      ? { title: "Wallet refund completed", body: `₦${(amount / 100).toFixed(2)} has been credited to your wallet.`, template: "WALLET_REFUNDED" }
      : result.status === "SUBMITTED"
        ? { title: "Refund request submitted", body: "Your refund request was accepted for processing. This is not yet confirmation that the funds have been returned.", template: "PAYMENT_REFUND_PENDING" }
        : result.status === "FAILED"
          ? { title: "Refund request failed", body: "The provider rejected the refund request. Your wallet funds have been restored where applicable.", template: "PAYMENT_REFUND_FAILED" }
          : { title: "Refund under review", body: "Your refund is awaiting reconciliation. We will update you when the outcome is confirmed.", template: "PAYMENT_REFUND_PENDING" };
    await notifyAccount({
      customerAccountId: payment.customerAccountId, title: notice.title, body: notice.body,
      template: notice.template, relatedType: "PAYMENT", relatedId: payment.id,
      dedupeKey: created.reference, channels: ["IN_APP", "EMAIL"],
    }).catch(() => {});

    return ok({
      refund: refundPayload(result),
      deduplicated: false,
      message: result.status === "CONFIRMED"
        ? "Refund credited to the customer wallet."
        : result.status === "SUBMITTED"
          ? "Provider accepted the refund request; settlement is not yet confirmed."
          : result.status === "UNKNOWN"
            ? "Provider outcome is unknown. The amount remains reserved pending reconciliation."
            : result.status === "FAILED"
              ? "The provider rejected the refund request; reserved wallet funds were restored where applicable."
              : "Refund requires manual reconciliation. It has not been reported as paid.",
    }, 201);
  });
}
