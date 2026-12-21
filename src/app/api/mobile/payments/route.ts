// GET /api/mobile/payments — Payments & transactions (UI-UX §6.13)
// Serves the newest PAYMENT_HISTORY_CAP rows with an explicit `truncated` flag —
// a caller must be able to disclose "showing the most recent N" instead of
// silently presenting a cut-off list as complete. Additive field: older
// consumers (mobile app reads explicit keys) are unaffected.
import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";

const PAYMENT_HISTORY_CAP = 50;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const payments = await db.payment.findMany({
      where: { customerAccountId: ctx.account.id },
      orderBy: { createdAt: "desc" },
      take: PAYMENT_HISTORY_CAP,
      include: { refunds: { take: 10, orderBy: { createdAt: "desc" }, select: { reference: true, amount: true, destination: true, status: true, createdAt: true } } },
    });
    return ok({
      payments: payments.map((p) => ({
        id: p.id, // receipt-detail anchor (GET /api/mobile/payments/[id])
        reference: p.reference,
        amountNaira: p.amount / 100,
        capturedAmountNaira: (p.capturedAmount ?? (p.status === "SUCCESSFUL" ? p.amount : 0)) / 100,
        refundedAmountNaira: p.refundedAmount / 100,
        refundReservedAmountNaira: p.refundReservedAmount / 100,
        refunds: p.refunds.map((refund) => ({
          reference: refund.reference, amountNaira: refund.amount / 100,
          destination: refund.destination, status: refund.status,
          createdAt: refund.createdAt.toISOString(),
        })),
        provider: p.provider,
        status: p.status,
        purpose: p.purpose,
        failureReason: p.failureReason,
        initiatedAt: p.initiatedAt.toISOString(),
        confirmedAt: p.confirmedAt?.toISOString() ?? null,
      })),
      truncated: payments.length === PAYMENT_HISTORY_CAP,
    });
  });
}
