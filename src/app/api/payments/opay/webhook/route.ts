// POST /api/payments/opay/webhook — REAL OPay provider callback (app-to-app rail).
// Public endpoint (no session): trust comes from the HMAC-SHA512 callback
// signature (FR-PAY-002, verified against OPAY_PRIVATE_KEY) plus a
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

const OPAY_DECLINED = ["FAIL", "CLOSE", "CANCEL", "FAILED"]; // OPay status taxonomy → terminal decline

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId("opay");
  const rawBody = await req.text();
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  // 1. FR-PAY-002: validate the notification signature first — reject fakes before parsing.
  const verdict = opayAdapter.verifyWebhook(headers, rawBody);
  if (!verdict.valid) {
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_REJECTED",
      entityType: "Payment",
      entityId: "unknown",
      after: { reason: verdict.reason, provider: "OPAY" },
      source: "OPAY_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: false, error: { code: "SIGNATURE_INVALID", message: verdict.reason } }, { status: 401 });
  }

  // 2. Map the event to our payment record. OPay's payment notification carries
  //    our `reference` and its own `orderNo` (stored as providerRef at initiation).
  const data = verdict.data ?? {};
  const reference = String(data.reference ?? "");
  const opayOrderNo = data.orderNo !== undefined && data.orderNo !== null ? String(data.orderNo) : undefined;
  const notificationStatus = String(data.status ?? "").toUpperCase();
  const payment = reference ? await db.payment.findUnique({ where: { reference } }) : null;
  if (!payment) {
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNMATCHED",
      entityType: "Payment",
      entityId: reference || opayOrderNo || "unknown",
      after: { event: verdict.event, orderNo: opayOrderNo, provider: "OPAY" },
      source: "OPAY_WEBHOOK",
      correlationId,
    });
    // 200: nothing to settle, but the delivery itself is fine (avoid retry storms).
    return NextResponse.json({ ok: true, data: { matched: false, reason: "No local payment for reference" } });
  }
  if (payment.provider !== "OPAY") {
    // Cross-provider replay guard: a FLW reference delivered through the OPay
    // endpoint must never settle through the wrong rail.
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_REJECTED",
      entityType: "Payment",
      entityId: payment.id,
      after: { reason: `reference ${reference} belongs to provider ${payment.provider}`, provider: "OPAY" },
      source: "OPAY_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: true, data: { matched: false, reason: "PROVIDER_MISMATCH" } });
  }

  // 3. FR-PAY-003: confirm server-to-server with OPay before money moves.
  const verification = await opayAdapter.verifyTransaction(reference);
  if (!verification.verified) {
    const providerStatus = notificationStatus || verification.status;
    if (OPAY_DECLINED.includes(providerStatus)) {
      const settled = await settlePayment({
        reference,
        outcome: "FAILED",
        source: "OPAY_WEBHOOK",
        failureReason: `Provider status "${providerStatus}"`,
        providerRef: verification.providerRef ?? opayOrderNo,
        correlationId,
      });
      return NextResponse.json({ ok: true, data: settled });
    }
    await audit({
      actor: null,
      action: "PAYMENT_WEBHOOK_UNVERIFIED",
      entityType: "Payment",
      entityId: payment.id,
      after: { reason: verification.reason ?? "verification failed", providerStatus },
      source: "OPAY_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: verification.reason ?? "not verified" } });
  }

  // 4. Amount reconciliation (FR-PAY-007): provider amount must match the initiated amount.
  if (verification.amount !== undefined && verification.amount !== payment.amount) {
    // Guarded: only a payment still awaiting settlement can be failed. A
    // concurrent verified settle (webhook retry race) must win — never flip a
    // credited wallet back to FAILED.
    const done = await db.payment.updateMany({
      where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] } },
      data: {
        status: "FAILED",
        failureReason: `Amount mismatch: provider ${verification.amount} vs initiated ${payment.amount}`,
        providerRef: verification.providerRef ?? opayOrderNo,
      },
    });
    // The OPay adapter carries no provider refund rail (OPay refunds run from
    // the merchant dashboard), so a mismatched capture is recorded for manual
    // reversal at the provider console — the failureReason/audit carries the
    // operator instruction, mirroring the platform's honest-degradation rule.
    await audit({
      actor: null,
      action: "PAYMENT_AMOUNT_MISMATCH",
      entityType: "Payment",
      entityId: payment.id,
      before: { status: payment.status, amount: payment.amount },
      after: {
        providerAmount: verification.amount,
        providerRef: verification.providerRef ?? null,
        overwritten: done.count === 0,
        manualReversal: "reverse the captured amount from the OPay merchant dashboard",
      },
      source: "OPAY_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: "AMOUNT_MISMATCH" } });
  }

  // 5. Settle — idempotent credit (duplicate deliveries are no-ops). The
  //    server-to-server verification above authorises rescuing a payment a
  //    race wrongly expired/failed (allowRescue) — unverified paths cannot.
  const settled = await settlePayment({
    reference,
    outcome: "SUCCESSFUL",
    source: "OPAY_WEBHOOK",
    providerRef: verification.providerRef ?? opayOrderNo,
    correlationId,
    allowRescue: true,
  });
  return NextResponse.json({ ok: true, data: settled });
}
