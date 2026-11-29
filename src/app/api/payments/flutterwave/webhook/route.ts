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

export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId("flw");
  const rawBody = await req.text();
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  // 1. FR-PAY-002: validate the notification signature first — reject fakes before parsing.
  const verdict = flutterwaveAdapter.verifyWebhook(headers, rawBody);
  if (!verdict.valid) {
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

  // 2. Map the event to our payment record.
  const data = verdict.data ?? {};
  const reference = String(data.tx_ref ?? "");
  const flwTxId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
  const payment = reference ? await db.payment.findUnique({ where: { reference } }) : null;
  if (!payment) {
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
  const verification = await flutterwaveAdapter.verifyTransaction(reference);
  if (!verification.verified) {
    const providerStatus = String(data.status ?? verification.status ?? "unknown");
    if (["cancelled", "failed", "abandoned", "reversed"].includes(providerStatus)) {
      const settled = await settlePayment({
        reference,
        outcome: "FAILED",
        source: "FLW_WEBHOOK",
        failureReason: `Provider status "${providerStatus}"`,
        providerRef: flwTxId,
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
      source: "FLW_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: verification.reason ?? "not verified" } });
  }

  // 4. Amount reconciliation (FR-PAY-007): provider amount must match the initiated amount.
  if (verification.amount !== undefined && verification.amount !== payment.amount) {
    // Guarded: only a payment still awaiting settlement can be failed. A concurrent
    // verified settle (webhook retry race) must win — never flip a credited wallet
    // back to FAILED (that re-opened a double-payout path, L5 sweep finding).
    const done = await db.payment.updateMany({
      where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] } },
      data: { status: "FAILED", failureReason: `Amount mismatch: provider ${verification.amount} vs initiated ${payment.amount}`, providerRef: verification.providerRef ?? flwTxId },
    });
    // Sweep round 3 — auto-return of a mismatched capture: the verification above
    // is signature-checked AND server-verified, so this capture is REAL money that
    // did not match the initiated amount. Marking FAILED alone used to strand the
    // payer's money (the refund rail requires a settlement row a mismatch never
    // has). The provider refund rail is the conservative direction — give the
    // payer their money back — and REVERSED (terminal) records the return. When
    // the rail is unavailable the failureReason carries the operator instruction.
    if (done.count === 1 && verification.providerRef) {
      let returned = false;
      let refundDetail = "no provider refund rail available";
      try {
        const adapter = getAdapter(payment.provider);
        if (adapter.refundTransaction && adapter.isConfigured()) {
          const r = await adapter.refundTransaction(verification.providerRef, verification.amount);
          returned = r.refunded;
          refundDetail = r.refunded ? `provider accepted refund (ref ${r.providerRef ?? "-"})` : `provider refused: ${r.reason ?? "unknown"}`;
        }
      } catch (e) {
        refundDetail = `provider refund error: ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}`;
      }
      if (returned) {
        await db.payment.updateMany({
          where: { id: payment.id, status: "FAILED" },
          data: { status: "REVERSED", failureReason: `Amount mismatch: provider ${verification.amount} vs initiated ${payment.amount} — captured amount returned to payer` },
        });
      }
      await audit({
        actor: null,
        action: "PAYMENT_MISMATCH_REFUND",
        entityType: "Payment",
        entityId: payment.id,
        after: { reference: payment.reference, providerAmount: verification.amount, initiated: payment.amount, returned, detail: refundDetail, providerRef: verification.providerRef },
        source: "FLW_WEBHOOK",
        correlationId,
      });
    }
    await audit({
      actor: null,
      action: "PAYMENT_AMOUNT_MISMATCH",
      entityType: "Payment",
      entityId: payment.id,
      before: { status: payment.status, amount: payment.amount },
      after: { providerAmount: verification.amount, providerRef: verification.providerRef ?? null, overwritten: done.count === 0 },
      source: "FLW_WEBHOOK",
      correlationId,
    });
    return NextResponse.json({ ok: true, data: { matched: true, settled: false, reason: "AMOUNT_MISMATCH" } });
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
  return NextResponse.json({ ok: true, data: settled });
}
