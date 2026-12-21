// GET /api/mobile/payments/[id] — single payment receipt (FR-CUS-010).
// The payment-history list (UI-UX §6.13) shows the newest 50 rows; this route
// serves the full receipt for ONE of them — provider reference, timestamps,
// purpose and the honest failure reason — to the owner only. Non-owned ids are
// an indistinguishable 404 (never 403: a probe must not be able to enumerate
// payment ids and learn which exist).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { isRefRowFor } from "@/lib/payments/refund-math";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const caller = await requireCustomer(req);
    const { id } = await ctx.params;
    const payment = await db.payment.findFirst({
      where: { id, customerAccountId: caller.account.id },
      include: {
        account: { select: { accountNumber: true } },
        refunds: { take: 21, orderBy: { createdAt: "desc" }, include: { events: { take: 50, orderBy: { createdAt: "asc" } } } },
      },
    });
    if (!payment) throw new ApiError("NOT_FOUND", "Payment not found", 404);
    // Wallet ledger rows of THIS payment that the customer may see: the
    // settlement / refund rows carrying this payment's reference. These prove
    // where the money landed without exposing other payments' entries.
    // §34 round 3: the take-20 cap previously dropped rows 21+ silently — a
    // funding + multiple refunds/reversals could outgrow the window and the
    // receipt would under-show without saying so. Fetch one past the cap and
    // disclose `ledgerTruncated` honestly.
    const LEDGER_CAP = 20;
    const refundLedgerReferences = payment.refunds.flatMap((refund) => [
      `REFUND-${refund.reference}`, `REV-${refund.reference}`, `RESTORE-${refund.reference}`,
    ]);
    const ledger = payment.walletId
      ? await db.walletLedger.findMany({
          where: {
            walletId: payment.walletId,
            OR: [
              { reference: `FUND-${payment.reference}` },
              { reference: { startsWith: `REF-${payment.reference}` } },
              { reference: { in: refundLedgerReferences } },
            ],
          },
          orderBy: { createdAt: "asc" },
          take: 401,
          select: { reference: true, direction: true, amount: true, type: true, note: true, createdAt: true },
        })
      : [];
    const ownedLedger = ledger.filter((row) =>
      row.reference === `FUND-${payment.reference}` ||
      isRefRowFor(payment.reference, row.reference) ||
      refundLedgerReferences.includes(row.reference)
    );
    const ledgerTruncated = ownedLedger.length > LEDGER_CAP;
    const ledgerRows = ledgerTruncated ? ownedLedger.slice(0, LEDGER_CAP) : ownedLedger;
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
        accountNumber: payment.account.accountNumber,
        // §34: payments recorded before wallet-linked receipts carry no wallet
        // linkage — the "no ledger rows" empty state needs an honest reason,
        // not an implied "yet".
        linkedToWallet: payment.walletId !== null,
      },
      ledger: ledgerRows.map((l) => ({
        reference: l.reference, direction: l.direction, amountNaira: l.amount / 100,
        type: l.type, note: l.note, createdAt: l.createdAt.toISOString(),
      })),
      ledgerTruncated,
      refundsTruncated: payment.refunds.length > 20,
      refunds: payment.refunds.slice(0, 20).map((refund) => ({
        reference: refund.reference, amountNaira: refund.amount / 100,
        destination: refund.destination, status: refund.status,
        createdAt: refund.createdAt.toISOString(),
        submittedAt: refund.submittedAt?.toISOString() ?? null,
        confirmedAt: refund.confirmedAt?.toISOString() ?? null,
        events: refund.events.map((event) => ({
          eventType: event.eventType, createdAt: event.createdAt.toISOString(),
        })),
      })),
    });
  });
}
