// POST /api/payments/refund/reconcile — controlled staff reconciliation.
// Confirmation requires a provider/manual reference and explicit evidence note.
// A request being accepted or submitted is never sufficient to confirm it.
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { auditInTx } from "@/lib/audit";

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

    const result = await db.$transaction(async (tx) => {
      const refund = await tx.refund.findUnique({ where: { id: refundId }, include: { payment: true } });
      if (!refund) throw new ApiError("NOT_FOUND", "Refund not found", 404);
      if (!["SUBMITTED", "UNKNOWN", "MANUAL_REVIEW"].includes(refund.status)) {
        throw new ApiError("INVALID_STATUS", `Refund in ${refund.status} state cannot be reconciled`, 409);
      }
      const payment = refund.payment;
      const reserved = await tx.payment.updateMany({
        where: { id: payment.id, refundReservedAmount: { gte: refund.amount } },
        data: action === "CONFIRM"
          ? { refundReservedAmount: { decrement: refund.amount }, refundedAmount: { increment: refund.amount }, status: payment.refundedAmount + refund.amount >= (payment.capturedAmount ?? payment.amount) ? "REFUNDED" : "SUCCESSFUL" }
          : { refundReservedAmount: { decrement: refund.amount } },
      });
      if (reserved.count !== 1) throw new ApiError("REFUND_RESERVATION_MISMATCH", "Payment refund reservation is missing or inconsistent; manual database reconciliation is required", 409);
      const updated = await tx.refund.update({
        where: { id: refund.id },
        data: action === "CONFIRM"
          ? { status: "CONFIRMED", manualReference: evidenceReference, reconciliationNote: note, reconciledAt: new Date(), confirmedAt: new Date(), failureReason: null }
          : { status: "FAILED", manualReference: evidenceReference || null, reconciliationNote: note, reconciledAt: new Date(), failureReason: note },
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
      await auditInTx(tx, {
        actor: user, action: action === "CONFIRM" ? "PAYMENT_REFUND_CONFIRMED" : "PAYMENT_REFUND_FAILED",
        entityType: "Refund", entityId: refund.id,
        before: { status: refund.status, paymentStatus: payment.status },
        after: { status: updated.status, action, evidenceReference: evidenceReference || null, note },
        source: "STAFF_RECONCILIATION",
      });
      return updated;
    });
    return ok({
      refund: result,
      message: action === "CONFIRM"
        ? "Refund marked confirmed from supplied evidence. Portal-service revocation, where applicable, must also be reconciled."
        : "Refund marked failed and its reserved amount released.",
    });
  });
}
