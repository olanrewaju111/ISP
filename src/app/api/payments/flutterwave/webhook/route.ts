// POST /api/payments/flutterwave/webhook — REAL Flutterwave provider callback.
// Public endpoint (no session): trust comes from the verif-hash signature header
// (FR-PAY-002) plus a server-to-server transaction verification before any credit
// (FR-PAY-003). Idempotent (FR-PAY-004/FR-WAL-006). Flutterwave expects HTTP 200 for
// handled deliveries; a non-200 makes it retry, so only signature failures return 401.
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { newCorrelationId } from "@/lib/audit";
import { flutterwaveAdapter } from "@/lib/payments/flutterwave";
import { settlePayment } from "@/lib/payments/settle";
import { getAdapter } from "@/lib/payments";
import { notifyAccount } from "@/lib/wallet";
import { logEvent } from "@/lib/observability";
import { safeProviderRequestId } from "@/lib/provider-log-metadata";
import { safeRefundOutcomeReason } from "@/lib/payment-errors";
import { readBoundedRawText } from "@/lib/bounded-raw-body";
import { RequestBodyTooLargeError } from "@/lib/bounded-json";

export async function POST(req: NextRequest) {
  const started = Date.now();
  const correlationId = newCorrelationId("flw");
  const requestId = safeProviderRequestId(req.headers.get("x-mwc-trace-id"), correlationId);
  logEvent("info", "provider", "flutterwave.webhook.received", { requestId, correlationId });
  let rawBody: string;
  try {
    // Provider callbacks are small JSON documents; cap allocation while preserving
    // the exact UTF-8 text used by the signature verifier.
    rawBody = await readBoundedRawText(req, 64 * 1024);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      logEvent("warn", "provider", "flutterwave.webhook.body_too_large", { requestId, correlationId, durationMs: Date.now() - started });
      return NextResponse.json(
        { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "Webhook payload exceeds the 64 KiB limit" } },
        { status: 413 },
      );
    }
    logEvent("warn", "provider", "flutterwave.webhook.body_invalid", { requestId, correlationId, durationMs: Date.now() - started });
    return NextResponse.json(
      { ok: false, error: { code: "INVALID_PAYLOAD", message: "Webhook payload is not valid UTF-8" } },
      { status: 400 },
    );
  }
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  // 1. FR-PAY-002: validate the notification signature first — reject fakes before parsing.
  const verdict = flutterwaveAdapter.verifyWebhook(headers, rawBody);
  if (!verdict.valid) {
    logEvent("warn", "provider", "flutterwave.webhook.signature_rejected", { requestId, correlationId, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_REJECTED",
      entityType: "Payment",
      entityId: "unknown",
      after: { reason: verdict.reason, provider: "FLUTTERWAVE" },
      source: "FLW_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: false, error: { code: "SIGNATURE_INVALID", message: verdict.reason } }, { status: 401 });
  }

  logEvent("info", "provider", "flutterwave.webhook.signature_accepted", { requestId, correlationId });

  // 2. Map the event to our payment record.
  const data = verdict.data ?? {};
  const reference = String(data.tx_ref ?? "");
  const flwTxId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
  const payment = reference ? await db.payment.findUnique({ where: { reference } }) : null;
  if (!payment) {
    logEvent("warn", "provider", "flutterwave.webhook.unmatched", { requestId, correlationId, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNMATCHED",
      entityType: "Payment",
      entityId: reference || "unknown",
      after: { event: verdict.event, flwTxId, provider: "FLUTTERWAVE" },
      source: "FLW_WEBHOOK",
      correlationId,
    });
    // 200: nothing to settle, but the delivery itself is fine (avoid retry storms).
    return NextResponse.json({ ok: true, data: { matched: false, reason: "No local payment for tx_ref" } });
  }

  // 3. FR-PAY-003: confirm server-to-server with Flutterwave before money moves.
  const verification = await flutterwaveAdapter.verifyTransaction(reference, { correlationId, operation: "verification" });
  if (!verification.verified) {
    logEvent("warn", "provider", "flutterwave.webhook.verification_failed", { requestId, correlationId, durationMs: Date.now() - started });
    const providerStatus = String(data.status ?? verification.status ?? "unknown");

    // A signed callback is not sufficient proof of a failed/expired transaction.
    // Leave the payment unchanged until provider verification establishes its state.
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNVERIFIED",
      entityType: "Payment",
      entityId: payment.id,
      after: { reason: verification.reason ?? "verification failed", providerStatus },
      source: "FLW_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: { matched: true, settled: false, reason: verification.reason ?? "not verified" },
    });
  }

  // 4. Amount mismatch: persist the verified capture and a durable refund
  // reservation. Never mark it refunded merely because Flutterwave accepted a request.
  if (verification.amount !== undefined && verification.amount !== payment.amount) {
    if (!Number.isSafeInteger(verification.amount) || verification.amount <= 0 || verification.amount > 2_147_483_647) {
      return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: "INVALID_CAPTURE_REQUIRES_MANUAL_REVIEW" } });
    }
    const referenceForRefund = `RFD-MISMATCH-${payment.reference}`;
    let refund = await db.refund.findUnique({ where: { idempotencyKey: `mismatch:${payment.id}` } });
    if (!refund) {
      try {
        refund = await db.$transaction(async (tx) => {
          const claimed = await tx.payment.updateMany({
            where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] }, capturedAmount: null },
            data: {
              status: "FAILED",
              capturedAmount: verification.amount!,
              providerRef: verification.providerRef ?? flwTxId ?? null,
              refundReservedAmount: { increment: verification.amount! },
              failureReason: `Verified captured amount mismatch: captured ${verification.amount} kobo; initiated ${payment.amount} kobo. Refund reconciliation required.`,
            },
          });
          if (claimed.count !== 1) return null;
          const created = await tx.refund.create({
            data: {
              reference: referenceForRefund,
              paymentId: payment.id,
              idempotencyKey: `mismatch:${payment.id}`,
              amount: verification.amount!,
              currency: "NGN",
              destination: "ORIGINAL_METHOD",
              status: "PENDING",
              provider: "FLUTTERWAVE",
              providerRef: verification.providerRef ?? flwTxId ?? null,
              reason: "Verified provider capture differs from initiated amount",
              requestedBy: null,
            },
          });
          await tx.refundEvent.create({
            data: {
              refundId: created.id, eventType: "CAPTURE_AMOUNT_MISMATCH",
              source: "FLW_WEBHOOK", detail: `Captured ${verification.amount} kobo; initiated ${payment.amount} kobo`,
              providerRef: verification.providerRef ?? flwTxId ?? null, correlationId,
            },
          });
          return created;
        });
      } catch (error) {
        // A duplicate delivery may race the first insert; retrieve the durable record.
        refund = await db.refund.findUnique({ where: { idempotencyKey: `mismatch:${payment.id}` } });
        if (!refund) throw error;
      }
    }
    if (refund && refund.status === "PENDING") {
      const dispatch = await db.$transaction(async (tx) => {
        const claimed = await tx.refund.updateMany({
          where: { id: refund!.id, status: "PENDING", submittedAt: null },
          data: { status: "UNKNOWN", submittedAt: new Date() },
        });
        if (claimed.count === 1) {
          await tx.refundEvent.create({
            data: { refundId: refund!.id, eventType: "PROVIDER_DISPATCH_CLAIMED", source: "FLW_WEBHOOK", detail: "At-most-once mismatch refund dispatch claimed", providerRef: refund!.providerRef, correlationId },
          });
        }
        return claimed;
      });
      if (dispatch.count === 1) {
      let outcome: { status: "SUBMITTED" | "REJECTED" | "UNKNOWN"; providerRef?: string; reason?: string };
      try {
        const adapter = getAdapter("FLUTTERWAVE");
        outcome = adapter.refundTransaction && adapter.isConfigured() && verification.providerRef
          ? await adapter.refundTransaction(verification.providerRef, verification.amount, { correlationId, operation: "refund" })
          : { status: "REJECTED", reason: "Automated provider refund is unavailable; manual reconciliation required" };
      } catch {
        outcome = { status: "UNKNOWN", reason: "Provider refund outcome is unknown; reconciliation is required" };
      }
      const safeReason = safeRefundOutcomeReason(outcome.status);
      await db.$transaction(async (tx) => {
        const current = await tx.refund.findUnique({ where: { id: refund!.id } });
        if (!current || current.status !== "UNKNOWN") return;
        const nextStatus = outcome.status === "REJECTED" ? "MANUAL_REVIEW" : outcome.status;
        const claimed = await tx.refund.updateMany({
          where: { id: current.id, status: "UNKNOWN" },
          data: { status: nextStatus },
        });
        if (claimed.count !== 1) return;
        if (outcome.status === "REJECTED") {
          await tx.refund.update({ where: { id: current.id }, data: { failureReason: safeReason } });
        } else {
          await tx.refund.update({
            where: { id: current.id },
            data: { providerRef: outcome.providerRef ?? current.providerRef, submittedAt: outcome.status === "SUBMITTED" ? new Date() : null, failureReason: outcome.status === "UNKNOWN" ? safeReason : null },
          });
        }
        await tx.refundEvent.create({
          data: {
            refundId: current.id,
            eventType: outcome.status === "SUBMITTED" ? "PROVIDER_SUBMITTED" : outcome.status === "UNKNOWN" ? "PROVIDER_OUTCOME_UNKNOWN" : "MANUAL_REVIEW_REQUIRED",
            source: "FLW_WEBHOOK", detail: safeReason,
            providerRef: outcome.providerRef ?? current.providerRef, correlationId,
          },
        });
      });
      }
    }
    await audit({
      actor: null, action: "PAYMENT_AMOUNT_MISMATCH_REFUND_RESERVED",
      entityType: "Payment", entityId: payment.id,
      after: { reference: payment.reference, initiatedAmount: payment.amount, capturedAmount: verification.amount, refundReference: refund?.reference ?? referenceForRefund, refundStatus: refund?.status ?? "PENDING" },
      source: "FLW_WEBHOOK", correlationId,
    });
    await notifyAccount({
      customerAccountId: payment.customerAccountId,
      title: "Payment under review",
      body: "The provider confirmed an amount different from the initiated payment. No wallet credit or voucher access was granted; the captured funds are being reconciled.",
      template: "PAYMENT_REFUND_PENDING", relatedType: "PAYMENT", relatedId: payment.id,
      dedupeKey: `mismatch:${payment.id}`, channels: ["IN_APP", "EMAIL"],
    }).catch(() => {});
    return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: "AMOUNT_MISMATCH_REFUND_RECONCILIATION" } });
  }

  // 5. Settle — idempotent credit (duplicate deliveries are no-ops). The
  // server-to-server verification above is what authorises rescuing a payment a
  // race wrongly expired/failed (allowRescue) — unverified console paths cannot.
  const settled = await settlePayment({
    reference,
    outcome: "SUCCESSFUL",
    source: "FLW_WEBHOOK",
    providerRef: verification.providerRef ?? flwTxId,
    correlationId,
    allowRescue: true,
  });
  logEvent("info", "provider", "flutterwave.webhook.completed", { requestId, correlationId, durationMs: Date.now() - started, settled: Boolean(settled) });
  return NextResponse.json({ ok: true, data: settled });
}
