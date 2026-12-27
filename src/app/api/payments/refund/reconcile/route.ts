// POST /api/payments/refund/reconcile — controlled staff reconciliation.
// Confirmation requires a provider/manual reference and explicit evidence note.
// A request being accepted or submitted is never sufficient to confirm it.
import { NextRequest } from "next/server";
import type { Prisma } from "@/lib/prisma-client";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";
import { runHotspotDisconnectJobProcessor } from "@/lib/hotspot-recovery";
import { creditWalletInTx, WalletError, notifyAccount } from "@/lib/wallet";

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

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.refund");
    let body: Record<string, unknown>;
    try { body = await req.json() as Record<string, unknown>; }
    catch { throw new ApiError("VALIDATION", "Request body must be valid JSON", 400); }
    const refundId = typeof body.refundId === "string" ? body.refundId.trim() : "";
    const action = body.action === "CONFIRM" || body.action === "FAIL" ? body.action : null;
    const evidenceReference = typeof body.evidenceReference === "string" ? body.evidenceReference.trim() : "";
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!refundId || refundId.length > 64 || !action) throw new ApiError("VALIDATION", "refundId and action CONFIRM or FAIL are required");
    if (!note || note.length < 12 || note.length > 1000) throw new ApiError("VALIDATION", "A reconciliation note of 12-1000 characters is required");
    if (action === "CONFIRM" && (!evidenceReference || evidenceReference.length > 128)) {
      throw new ApiError("VALIDATION", "A provider/bank evidence reference is required to confirm a refund");
    }

    let enforcementJobsQueued = 0;
    const result = await db.$transaction(async (tx) => {
      const refund = await tx.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
      if (!refund) throw new ApiError("NOT_FOUND", "Refund not found", 404);
      if (!["PENDING", "SUBMITTED", "UNKNOWN", "MANUAL_REVIEW"].includes(refund.status)) {
        throw new ApiError("INVALID_STATUS", `Refund in ${refund.status} state cannot be reconciled`, 409);
      }
      // Atomically claim the refund row first. Without this guard, two staff
      // requests could both increment refundedAmount while reconciling one refund.
      const claimedRefund = await tx.refund.updateMany({
        where: { id: refund.id, status: refund.status },
        data: { status: action === "CONFIRM" ? "CONFIRMED" : "FAILED" },
      });
      if (claimedRefund.count !== 1) throw new ApiError("REFUND_CONFLICT", "This refund was reconciled by another request", 409);
      const payment = refund.payment;
      const reserved = await tx.payment.updateMany({
        where: { id: payment.id, refundReservedAmount: { gte: refund.amount } },
        data: action === "CONFIRM"
          ? {
              refundReservedAmount: { decrement: refund.amount },
              refundedAmount: { increment: refund.amount },
            }
          : { refundReservedAmount: { decrement: refund.amount } },
      });
      if (reserved.count !== 1) throw new ApiError("REFUND_RESERVATION_MISMATCH", "Payment refund reservation is missing or inconsistent; manual database reconciliation is required", 409);
      if (action === "CONFIRM") {
        // Read the post-increment total, not the stale payment snapshot. Two
        // different partial refunds may reconcile concurrently; status must
        // reflect the aggregate total after both atomic increments.
        await syncRefundedPaymentStatus(tx, payment.id);
      }
      if (action === "FAIL" && refund.destination === "ORIGINAL_METHOD" && !payment.purpose.startsWith("VOUCHER_PURCHASE:")) {
        const reversal = await tx.walletLedger.findUnique({ where: { reference: `REV-${refund.reference}` } });
        if (reversal) {
          const restored = await creditWalletInTx(tx, {
            walletId: reversal.walletId, amount: refund.amount, type: "REVERSAL",
            reference: `RESTORE-${refund.reference}`,
            note: `Restore wallet funds after failed original-method refund ${refund.reference}`,
          });
          await tx.refundEvent.create({
            data: {
              refundId: refund.id, eventType: "WALLET_FUNDS_RESTORED", actorId: user.userId,
              source: "WALLET_LEDGER", detail: `Ledger RESTORE-${refund.reference}; balanceAfter=${restored.balanceAfter}`,
            },
          });
        }
      }
      const updated = await tx.refund.update({
        where: { id: refund.id },
        data: action === "CONFIRM"
          ? { manualReference: evidenceReference, reconciliationNote: note, reconciledAt: new Date(), confirmedAt: new Date(), failureReason: null }
          : { manualReference: evidenceReference || null, reconciliationNote: note, reconciledAt: new Date(), failureReason: note },
      });
      await tx.refundEvent.create({
        data: {
          refundId: refund.id,
          eventType: action === "CONFIRM" ? "REFUND_CONFIRMED" : "REFUND_FAILED",
          actorId: user.userId,
          source: "STAFF_RECONCILIATION",
          detail: note,
          providerRef: evidenceReference || refund.providerRef,
        },
      });
      if (action === "CONFIRM" && payment.purpose.startsWith("VOUCHER_PURCHASE:")) {
        // A confirmed portal-sale refund revokes the exact voucher and any
        // derived service entitlement. No stock is returned to AVAILABLE.
        const marker = await tx.voucherTransaction.findFirst({
          where: { type: "SOLD_TO_CUSTOMER", note: { contains: `Portal purchase #${payment.reference}#` } },
          orderBy: { createdAt: "desc" },
          include: { voucher: { include: { subscription: true } } },
        });
        if (marker && ["SOLD", "REDEEMED"].includes(marker.voucher.status)) {
          const changed = await tx.voucher.updateMany({
            where: { id: marker.voucherId, status: { in: ["SOLD", "REDEEMED"] } },
            data: { status: "REVOKED" },
          });
          if (changed.count === 1) {
            await tx.voucherTransaction.create({
              data: { voucherId: marker.voucherId, type: "REVOKED", actor: `refund:${user.userId}`, note: `Confirmed refund ${refund.reference}; voucher permanently retired` },
            });
          }
        }
        const subscription = marker?.voucher.subscription;
        if (subscription) {
          // Cancel only when non-terminal, but always inspect/revoke credentials
          // and queue active NAS sessions. A previously cancelled subscription
          // can still have a live NAS session after an earlier enforcement failure.
          if (!["CANCELLED", "EXPIRED", "FAILED"].includes(subscription.status)) {
            const changed = await tx.subscription.updateMany({
              where: { id: subscription.id, status: { notIn: ["CANCELLED", "EXPIRED", "FAILED"] } },
              data: { status: "CANCELLED", autoRenew: false },
            });
            if (changed.count === 1) {
              await tx.subscriptionEvent.create({
                data: { subscriptionId: subscription.id, event: "CANCELLED", fromStatus: subscription.status, toStatus: "CANCELLED", actor: `refund:${user.userId}`, note: `Confirmed refund ${refund.reference}` },
              });
            }
          }
          const credentials = await tx.hotspotReconnectCredential.findMany({
            where: { subscriptionId: subscription.id, revokedAt: null },
            select: { id: true, username: true, deviceMac: true, nasDeviceId: true, lastUsedAt: true },
          });
          const activeSessions = await tx.radiusSession.findMany({
            where: { subscriptionId: subscription.id, status: { in: ["ACTIVE", "STALE"] } },
            select: { id: true, username: true, nasDeviceId: true, acctSessionId: true },
          });
          const credentialByUsername = new Map(credentials.map((row) => [row.username, row]));
          // Queue every active RADIUS session, whether or not it had a
          // reconnect credential. This closes the old gap where an unbound
          // active session was only written to a FAILED log with no retry key.
          for (const session of activeSessions) {
            const credential = credentialByUsername.get(session.username);
            const idempotencyKey = `REFUND:${refund.reference}:SESSION:${session.id}`.slice(0, 190);
            await tx.hotspotDisconnectJob.upsert({
              where: { idempotencyKey },
              create: {
                idempotencyKey, subscriptionId: subscription.id,
                nasDeviceId: session.nasDeviceId ?? credential?.nasDeviceId ?? null,
                username: session.username, acctSessionId: session.acctSessionId,
                deviceMac: credential?.deviceMac ?? null, sourceReference: refund.reference,
                status: "PENDING",
              },
              update: {},
            });
            enforcementJobsQueued++;
          }
          // Recent authorization can race RADIUS Accounting-Start. Persist a
          // username/device job so RouterOS REST can remove the session even
          // before its Acct-Session-Id arrives.
          const activeNames = new Set(activeSessions.map((row) => row.username));
          for (const credential of credentials) {
            const recentlyUsed = Boolean(credential.lastUsedAt && Date.now() - credential.lastUsedAt.getTime() < 5 * 60_000);
            if (activeNames.has(credential.username) || !recentlyUsed) continue;
            const idempotencyKey = `REFUND:${refund.reference}:CREDENTIAL:${credential.id}`.slice(0, 190);
            await tx.hotspotDisconnectJob.upsert({
              where: { idempotencyKey },
              create: {
                idempotencyKey, subscriptionId: subscription.id,
                nasDeviceId: credential.nasDeviceId, username: credential.username,
                deviceMac: credential.deviceMac, sourceReference: refund.reference,
                status: "PENDING",
              },
              update: {},
            });
            enforcementJobsQueued++;
          }
          await tx.hotspotReconnectCredential.updateMany({
            where: { subscriptionId: subscription.id, revokedAt: null },
            data: { revokedAt: new Date(), revocationReason: `Confirmed refund ${refund.reference}` },
          });
          // Disconnect jobs are dispatched after this transaction commits.
        }
        const redemption = await tx.promoRedemption.findFirst({
          where: { paymentId: payment.id, status: "CONFIRMED" },
          orderBy: { createdAt: "desc" },
        });
        if (redemption) {
          await tx.promoRedemption.updateMany({ where: { id: redemption.id, status: "CONFIRMED" }, data: { status: "REVERSED" } });
          const grants = await tx.promotionalEntitlement.findMany({
            where: {
              OR: [
                { grantKey: `WALKIN:${redemption.id}` },
                { grantedBy: `WALKIN:${redemption.id}` }, // legacy grants created before grantKey migration
              ],
              status: { in: ["ALLOCATED", "ACTIVE"] },
            },
            select: { id: true, subscriptionId: true, dataMbGranted: true, dataMbUsed: true, entitlementType: true },
          });
          for (const grant of grants) {
            const revoked = await tx.promotionalEntitlement.updateMany({
              where: { id: grant.id, status: { in: ["ALLOCATED", "ACTIVE"] } },
              data: { status: "REVOKED" },
            });
            if (revoked.count === 1 && grant.subscriptionId && grant.entitlementType === "DATA") {
              // Remove only the unused portion. Already-consumed bonus data
              // remains in the historical usage totals; no negative balance.
              const unusedMb = Math.max(0, grant.dataMbGranted - grant.dataMbUsed);
              let subscriptionState = await tx.subscription.findUnique({
                where: { id: grant.subscriptionId }, select: { status: true, promoDataMb: true, promoDataUsedMb: true },
              });
              let balanceAdjusted = unusedMb <= 0;
              // Retry a guarded absolute adjustment if concurrent RADIUS usage
              // changes the aggregate. Never leave a revoked grant in an
              // inflated subscription balance or drive the aggregate below
              // already-consumed promo data.
              for (let attempt = 0; unusedMb > 0 && attempt < 4 && !balanceAdjusted; attempt++) {
                if (!subscriptionState) throw new ApiError("PROMO_BALANCE_MISSING", "Subscription promotional balance is missing; refund reconciliation requires manual review", 409);
                const targetPromoMb = Math.max(
                  subscriptionState.promoDataUsedMb,
                  subscriptionState.promoDataMb - unusedMb,
                  0,
                );
                const adjusted = await tx.subscription.updateMany({
                  where: {
                    id: grant.subscriptionId,
                    promoDataMb: subscriptionState.promoDataMb,
                    promoDataUsedMb: subscriptionState.promoDataUsedMb,
                  },
                  data: { promoDataMb: targetPromoMb },
                });
                balanceAdjusted = adjusted.count === 1;
                if (!balanceAdjusted) {
                  subscriptionState = await tx.subscription.findUnique({
                    where: { id: grant.subscriptionId },
                    select: { status: true, promoDataMb: true, promoDataUsedMb: true },
                  });
                }
              }
              if (!balanceAdjusted) throw new ApiError("PROMO_BALANCE_CONCURRENT_CHANGE", "Could not reconcile promotional balance after refund; reservation remains pending for retry", 409);
              await tx.subscriptionEvent.create({
                data: {
                  subscriptionId: grant.subscriptionId, event: "PROMO_REVOKED",
                  toStatus: subscriptionState?.status ?? "CANCELLED",
                  actor: `refund:${user.userId}`,
                  note: `Refund ${refund.reference}: revoked ${unusedMb}MB unused promotional data; balance adjusted to ${Math.max(subscriptionState?.promoDataUsedMb ?? 0, (subscriptionState?.promoDataMb ?? 0) - unusedMb)}MB or lower after consumed usage floor`,
                },
              });
            }
          }
        }
      }
      await auditInTx(tx, {
        actor: user, action: action === "CONFIRM" ? "PAYMENT_REFUND_CONFIRMED" : "PAYMENT_REFUND_FAILED",
        entityType: "Refund", entityId: refund.id,
        before: { status: refund.status, paymentStatus: payment.status },
        after: { status: updated.status, action, evidenceReference: evidenceReference || null, note },
        source: "STAFF_RECONCILIATION",
      });
      return updated;
    }).catch((error) => {
      if (error instanceof WalletError) throw new ApiError(error.code, error.message, 409);
      throw error;
    });
    let enforcement = { claimed: 0, confirmed: 0, retried: 0, escalated: 0, pending: 0, queued: 0 };
    if (action === "CONFIRM" && enforcementJobsQueued) {
      enforcement.queued = enforcementJobsQueued;
      try {
        const attempt = await runHotspotDisconnectJobProcessor(50);
        enforcement = { ...enforcement, ...attempt };
      } catch {
        // Refund confirmation is already committed. Durable jobs remain PENDING
        // and will be retried by the protected scheduler.
      }
      enforcement.pending = await db.hotspotDisconnectJob.count({
        where: { sourceReference: result.reference, status: { in: ["PENDING", "RETRYING", "PROCESSING", "ESCALATED"] } },
      });
    }
    const paymentForNotice = await db.payment.findUnique({
      where: { id: result.paymentId }, select: { customerAccountId: true },
    });
    if (paymentForNotice) {
      await notifyAccount({
        customerAccountId: paymentForNotice.customerAccountId,
        title: action === "CONFIRM" ? "Refund confirmed" : "Refund request marked failed",
        body: action === "CONFIRM"
          ? "Your refund has been confirmed against provider/bank evidence."
          : "The refund was not completed. Any wallet funds reserved for the original-method refund have been restored where applicable.",
        template: action === "CONFIRM" ? "PAYMENT_REFUND_CONFIRMED" : "PAYMENT_REFUND_FAILED",
        relatedType: "PAYMENT", relatedId: result.paymentId,
        dedupeKey: `${result.reference}:${result.status}`, channels: ["IN_APP", "EMAIL"],
      }).catch(() => {});
    }
    return ok({
      refund: result,
      serviceEnforcement: enforcement,
      message: action === "CONFIRM"
        ? "Refund marked confirmed from supplied evidence. Any active hotspot sessions were sent through the real disconnect enforcement path; check serviceEnforcement for confirmed ACKs, queued retries and escalations."
        : "Refund marked failed and its reserved amount released.",
    });
  });
}
