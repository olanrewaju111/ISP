// GET /api/payments/[id] — staff payment receipt (finance plane, §34 round 3).
// The payments table shows actions (confirm / refund) but no per-payment
// money-proof; this serves ONE payment's full receipt — provider reference,
// timestamps, honest failure reason and the wallet ledger rows that prove
// where the money landed (FUND- / REF- rows for THIS payment only, boundary-
// safe against REF-PAY-0001234 prefix collisions).
//
// Param guard runs BEFORE the permission decision (parseAgentReportRange house
// pattern: params first, then authz). PII discipline: customer name + code +
// account number only — the same identity fields the payments table already
// renders; never checkoutUrl (token-bearing), idempotencyKey, or customer
// contact details. Unknown ids are an indistinguishable 404.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { isRefRowFor } from "@/lib/payments/refund-math";

/** Printability/length guard for a path id — rejects control characters and
 *  oversized blobs before any auth or database work. A cuid(25) passes; a
 *  10 MB header-smuggled path (or embedded newline) gets 400 INVALID_PARAM. */
function guardPaymentId(raw: string): string {
  const id = raw.trim();
  if (!id || id.length > 64 || !/^[\x21-\x7e]+$/.test(id)) {
    throw new ApiError("INVALID_PARAM", "id must be 1-64 printable ASCII characters", 400);
  }
  return id;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const { id } = await ctx.params;
    const paymentId = guardPaymentId(id);
    await requirePermission(req, "finance.read");

    const payment = await db.payment.findUnique({
      where: { id: paymentId },
      include: {
        account: { include: { customer: { select: { name: true, code: true } } } },
        refunds: { take: 100, orderBy: { createdAt: "desc" }, include: { events: { take: 100, orderBy: { createdAt: "asc" } } } },
      },
    });
    if (!payment) throw new ApiError("NOT_FOUND", "Payment not found", 404);
    const enforcementJobs = await db.hotspotDisconnectJob.findMany({
      where: { sourceReference: { in: payment.refunds.map((refund) => refund.reference) } },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: {
        id: true, sourceReference: true, status: true, attempts: true, maxAttempts: true,
        nextAttemptAt: true, lastAttemptAt: true, resolvedAt: true, lastError: true, updatedAt: true,
      },
    });

    // This payment's ledger rows only. Ledger references are globally unique,
    // so a reference-pattern lookup attributes rows even for legacy payments
    // whose Payment.walletId went null (pre-linkage era): the FUND-/REF- row
    // itself carries the payment's reference. REF- prefix matches are filtered
    // through isRefRowFor — REF-PAY-0001234 belongs to another payment.
    const LEDGER_CAP = 50;
    const refundLedgerReferences = payment.refunds.flatMap((refund) => [
      `REFUND-${refund.reference}`, `REV-${refund.reference}`, `RESTORE-${refund.reference}`,
    ]);
    const matched = await db.walletLedger.findMany({
      where: {
        OR: [
          { reference: `FUND-${payment.reference}` },
          { reference: { startsWith: `REF-${payment.reference}` } },
          { reference: { in: refundLedgerReferences } },
        ],
      },
      orderBy: { createdAt: "asc" },
      select: { reference: true, direction: true, amount: true, type: true, note: true, createdAt: true },
    });
    const owned = matched.filter((l) =>
      l.reference === `FUND-${payment.reference}` ||
      isRefRowFor(payment.reference, l.reference) ||
      refundLedgerReferences.includes(l.reference)
    );
    const ledgerTruncated = owned.length > LEDGER_CAP;
    const ledgerRows = ledgerTruncated ? owned.slice(0, LEDGER_CAP) : owned;

    return ok({
      payment: {
        id: payment.id,
        reference: payment.reference,
        provider: payment.provider,
        providerRef: payment.providerRef,
        amountNaira: payment.amount / 100,
        capturedAmountNaira: (payment.capturedAmount ?? (payment.status === "SUCCESSFUL" ? payment.amount : 0)) / 100,
        refundedAmountNaira: payment.refundedAmount / 100,
        refundReservedAmountNaira: payment.refundReservedAmount / 100,
        currency: payment.currency,
        purpose: payment.purpose,
        status: payment.status,
        failureReason: payment.failureReason,
        initiatedAt: payment.initiatedAt.toISOString(),
        confirmedAt: payment.confirmedAt?.toISOString() ?? null,
        customer: payment.account.customer.name,
        customerCode: payment.account.customer.code,
        accountNumber: payment.account.accountNumber,
        linkedToWallet: payment.walletId !== null,
      },
      ledger: ledgerRows.map((l) => ({
        reference: l.reference, direction: l.direction, amountNaira: l.amount / 100,
        type: l.type, note: l.note, createdAt: l.createdAt.toISOString(),
      })),
      ledgerTruncated,
      serviceEnforcement: enforcementJobs.map((job) => ({
        id: job.id, refundReference: job.sourceReference, status: job.status,
        attempts: job.attempts, maxAttempts: job.maxAttempts,
        nextAttemptAt: job.nextAttemptAt.toISOString(),
        lastAttemptAt: job.lastAttemptAt?.toISOString() ?? null,
        resolvedAt: job.resolvedAt?.toISOString() ?? null,
        lastError: job.lastError,
        updatedAt: job.updatedAt.toISOString(),
      })),
      refunds: payment.refunds.map((refund) => ({
        id: refund.id,
        reference: refund.reference,
        amountNaira: refund.amount / 100,
        currency: refund.currency,
        destination: refund.destination,
        status: refund.status,
        provider: refund.provider,
        providerRef: refund.providerRef,
        reason: refund.reason,
        failureReason: refund.failureReason,
        manualReference: refund.manualReference,
        reconciliationNote: refund.reconciliationNote,
        createdAt: refund.createdAt.toISOString(),
        submittedAt: refund.submittedAt?.toISOString() ?? null,
        confirmedAt: refund.confirmedAt?.toISOString() ?? null,
        reconciledAt: refund.reconciledAt?.toISOString() ?? null,
        events: refund.events.map((event) => ({
          eventType: event.eventType, source: event.source, detail: event.detail,
          providerRef: event.providerRef, createdAt: event.createdAt.toISOString(),
        })),
      })),
    });
  });
}
