// POST /api/payments/opay/webhook — REAL OPay provider callback (app-to-app rail).
// Public endpoint (no session): trust comes from the OPay HMAC-SHA3-512
// callback signature (FR-PAY-002) plus a server-to-server status check.
// server-to-server /cashier/status verification before any credit (FR-PAY-003).
// Idempotent (FR-PAY-004/FR-WAL-006). OPay expects HTTP 200 for handled
// deliveries and retries non-200s with growing intervals, so only signature
// failures return 401.
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { newCorrelationId } from "@/lib/audit";
import { opayAdapter } from "@/lib/payments/opay";
import { settlePayment } from "@/lib/payments/settle";
import { notifyAccount } from "@/lib/wallet";
import { logEvent } from "@/lib/observability";
import { safeProviderRequestId } from "@/lib/provider-log-metadata";
import { readBoundedRawText } from "@/lib/bounded-raw-body";
import { RequestBodyTooLargeError } from "@/lib/bounded-json";

export async function POST(req: NextRequest) {
  const started = Date.now();
  const correlationId = newCorrelationId("opay");
  const requestId = safeProviderRequestId(req.headers.get("x-mwc-trace-id"), correlationId);
  logEvent("info", "provider", "opay.webhook.received", { requestId, correlationId });
  let rawBody: string;
  try {
    // Provider callbacks are small JSON documents; cap allocation while preserving
    // the exact UTF-8 text used by the signature verifier.
    rawBody = await readBoundedRawText(req, 64 * 1024);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      logEvent("warn", "provider", "opay.webhook.body_too_large", { requestId, correlationId, durationMs: Date.now() - started });
      return NextResponse.json(
        { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "Webhook payload exceeds the 64 KiB limit" } },
        { status: 413 },
      );
    }
    logEvent("warn", "provider", "opay.webhook.body_invalid", { requestId, correlationId, durationMs: Date.now() - started });
    return NextResponse.json(
      { ok: false, error: { code: "INVALID_PAYLOAD", message: "Webhook payload is not valid UTF-8" } },
      { status: 400 },
    );
  }

  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });

  // Authenticate the documented OPay v1 callback before processing it.
  const verdict = opayAdapter.verifyWebhook(headers, rawBody);

  if (!verdict.valid) {
    logEvent("warn", "provider", "opay.webhook.signature_rejected", { requestId, correlationId, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_REJECTED",
      entityType: "Payment",
      entityId: "unknown",
      after: { reason: verdict.reason, provider: "OPAY" },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "SIGNATURE_INVALID",
          message: verdict.reason,
        },
      },
      { status: 401 },
    );
  }

  logEvent("info", "provider", "opay.webhook.signature_accepted", { requestId, correlationId });

  // The adapter returns the authenticated nested OPay payload.
  const data = verdict.data ?? {};
  const reference = typeof data.reference === "string" ? data.reference : "";
  const notificationStatus =
    typeof data.status === "string" ? data.status.toUpperCase() : "";
  const refunded = data.refunded === true;

  const payment = reference
    ? await db.payment.findUnique({ where: { reference } })
    : null;

  if (!payment) {
    logEvent("warn", "provider", "opay.webhook.unmatched", { requestId, correlationId, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNMATCHED",
      entityType: "Payment",
      entityId: reference || "unknown",
      after: { event: verdict.event, provider: "OPAY" },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: { matched: false, reason: "No local payment for reference" },
    });
  }

  if (payment.provider !== "OPAY") {
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_REJECTED",
      entityType: "Payment",
      entityId: payment.id,
      after: {
        reason: "Payment belongs to another provider",
        actualProvider: payment.provider,
        receivedProvider: "OPAY",
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: { matched: false, reason: "PROVIDER_MISMATCH" },
    });
  }

  // Refund notifications must never trigger a payment credit or voucher activation.
  if (refunded) {
    await audit({
      actor: null,
      action: "PAYMENT_REFUND_NOTIFICATION",
      entityType: "Payment",
      entityId: payment.id,
      after: {
        reference,
        notificationStatus,
        reason: "Refund notification requires separate reconciliation",
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: { matched: true, settled: false, reason: "REFUND_RECONCILIATION_REQUIRED" },
    });
  }

  // A decline or pending callback is not sufficient evidence to change payment state.
  if (notificationStatus !== "SUCCESS") {
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_NON_SUCCESS",
      entityType: "Payment",
      entityId: payment.id,
      after: {
        notificationStatus,
        reason: "Non-success callback does not authorize settlement or failure",
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: { matched: true, settled: false, reason: "NON_SUCCESS_NOTIFICATION" },
    });
  }

  // Server-to-server verification is authoritative; the callback alone never moves money.
  const verification = await opayAdapter.verifyTransaction(reference, { correlationId, operation: "verification" });

  if (!verification.verified) {
    logEvent("warn", "provider", "opay.webhook.verification_failed", { requestId, correlationId, durationMs: Date.now() - started });
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNVERIFIED",
      entityType: "Payment",
      entityId: payment.id,
      after: {
        reason: verification.reason ?? "Server-to-server verification failed",
        verificationStatus: verification.status,
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    return NextResponse.json({
      ok: true,
      data: {
        matched: true,
        settled: false,
        reason: verification.reason ?? "NOT_VERIFIED",
      },
    });
  }

  // Fail closed on every reconciliation field. Never substitute callback transactionId
  // or the local reference for OPay's stored order number.
  const reconciliationErrors: string[] = [];

  if (verification.amount === undefined || verification.amount !== payment.amount) {
    reconciliationErrors.push("AMOUNT_MISMATCH_OR_MISSING");
  }

  if (verification.currency !== "NGN" || payment.currency !== "NGN") {
    reconciliationErrors.push("CURRENCY_MISMATCH");
  }

  if (
    typeof verification.providerRef !== "string" ||
    !verification.providerRef ||
    !payment.providerRef ||
    verification.providerRef !== payment.providerRef
  ) {
    reconciliationErrors.push("PROVIDER_REFERENCE_MISMATCH");
  }

  if (verification.status !== "SUCCESS") {
    reconciliationErrors.push("PROVIDER_STATUS_NOT_SUCCESS");
  }

  if (reconciliationErrors.length > 0) {
    await audit({
      actor: null,
      action: "PAYMENT_RECONCILIATION_FAILED",
      entityType: "Payment",
      entityId: payment.id,
      before: {
        status: payment.status,
        amount: payment.amount,
        currency: payment.currency,
        providerRef: payment.providerRef,
      },
      after: {
        errors: reconciliationErrors,
        providerAmount: verification.amount ?? null,
        providerCurrency: verification.currency ?? null,
        providerRef: verification.providerRef ?? null,
        providerStatus: verification.status,
        manualReviewRequired: true,
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });

    // A verified NGN capture with a different amount is real money but must
    // not activate the purchased service or credit the requested amount. OPay
    // has no refund API here, so persist a manual refund reservation.
    if (
      verification.status === "SUCCESS" &&
      verification.currency === "NGN" &&
      Number.isSafeInteger(verification.amount) &&
      (verification.amount ?? 0) > 0 &&
      (verification.amount ?? 0) <= 2_147_483_647 &&
      verification.amount !== payment.amount
    ) {
      await db.$transaction(async (tx) => {
        const existing = await tx.refund.findUnique({ where: { idempotencyKey: `mismatch:${payment.id}` } });
        if (existing) return;
        const claimed = await tx.payment.updateMany({
          where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] }, capturedAmount: null },
          data: {
            status: "FAILED",
            capturedAmount: verification.amount!,
            providerRef: verification.providerRef ?? payment.providerRef,
            refundReservedAmount: { increment: verification.amount! },
            failureReason: `Verified OPay captured amount mismatch: captured ${verification.amount} kobo; initiated ${payment.amount} kobo. Manual refund required.`,
          },
        });
        if (claimed.count !== 1) return;
        const refund = await tx.refund.create({
          data: {
            reference: `RFD-MISMATCH-${payment.reference}`,
            paymentId: payment.id,
            idempotencyKey: `mismatch:${payment.id}`,
            amount: verification.amount!,
            currency: "NGN",
            destination: "ORIGINAL_METHOD",
            status: "MANUAL_REVIEW",
            provider: "OPAY",
            providerRef: verification.providerRef ?? payment.providerRef,
            reason: "Verified OPay capture differs from initiated amount; OPay refund must be reconciled manually",
            requestedBy: null,
          },
        });
        await tx.refundEvent.create({
          data: {
            refundId: refund.id, eventType: "CAPTURE_AMOUNT_MISMATCH",
            source: "OPAY_WEBHOOK", detail: `Captured ${verification.amount} kobo; initiated ${payment.amount} kobo`,
            providerRef: verification.providerRef ?? payment.providerRef, correlationId,
          },
        });
      });
    }

    if (verification.status === "SUCCESS" && verification.currency === "NGN" && Number.isSafeInteger(verification.amount) && (verification.amount ?? 0) > 0 && verification.amount !== payment.amount) {
      await notifyAccount({
        customerAccountId: payment.customerAccountId,
        title: "Payment under review",
        body: "The provider confirmed an amount different from the initiated payment. No wallet credit or voucher access was granted; the captured funds require manual refund reconciliation.",
        template: "PAYMENT_REFUND_PENDING", relatedType: "PAYMENT", relatedId: payment.id,
        dedupeKey: `mismatch:${payment.id}`, channels: ["IN_APP", "EMAIL"],
      }).catch(() => {});
    }

    // Do not mark a mismatch as paid or release goods. Verified captured funds
    // remain reserved for manual reconciliation; other mismatches stay pending.
    return NextResponse.json({
      ok: true,
      data: {
        matched: true,
        settled: false,
        reason: "RECONCILIATION_REQUIRED",
      },
    });
  }

  const settled = await settlePayment({
    reference,
    outcome: "SUCCESSFUL",
    source: "OPAY_WEBHOOK",
    providerRef: verification.providerRef,
    correlationId,
    allowRescue: true,
  });

  logEvent("info", "provider", "opay.webhook.completed", { requestId, correlationId, durationMs: Date.now() - started, settled: Boolean(settled) });
  return NextResponse.json({ ok: true, data: settled });
}
