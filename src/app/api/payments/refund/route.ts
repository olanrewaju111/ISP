// POST /api/payments/refund — FR-PAY-008 refunds & reversals (permission: finance.refund).
// Credits the wallet with a REFUND ledger row and attempts the provider refund
// rail afterwards (real Flutterwave; simulated providers record
// locally). Append-only — the original ledger row is never rewritten (§12).
//
// Adversarial redesign (sweep round 3 — the previous single-refund design had
// two money-path defects):
//   1. The SUCCESSFUL -> REFUNDED flip fired even for PARTIAL refunds, so the
//      remainder was permanently locked and the Σ-refund cap below was dead
//      code after the first call.
//   2. The provider rail ran BEFORE the wallet credit: a credit failure after
//      a provider acceptance reverted the payment to SUCCESSFUL while the
//      provider had already paid out — a staff retry would refund twice.
//
// New money discipline:
//   - The refund claim is the UNIQUE LEDGER ROW, not the payment status. The
//     reference is sequence-derived from existing REF rows of this payment
//     (REF-<ref> first, then REF-<ref>-2, -3, …), so a concurrent duplicate
//     collides on the unique constraint and retries with a re-read Σ (which
//     also re-evaluates the cap). Double-credit is impossible without a
//     schema change.
//   - Wallet credit FIRST, provider rail SECOND: the only order in which a
//     failure leaves a recoverable state (credit landed = money owed recorded;
//     provider refusal = wallet refund stands, follow up at the provider).
//   - The payment flips to REFUNDED only when Σ refunds reaches the original
//     capture (guarded updateMany — never resurrects a concurrent REFUNDED).
import { NextRequest } from "next/server";
import { requirePermission, handle, ok, ApiError, money2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { getAdapter } from "@/lib/payments";
import { refundLedgerReference, nextRefundSeq, isRefRowFor } from "@/lib/payments/refund-math";
import { creditWallet, notifyAccount } from "@/lib/wallet";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.refund");
    const body = await req.json();
    const payment = await db.payment.findUnique({
      where: { id: String(body.paymentId ?? "") },
      include: { account: { include: { customer: { select: { name: true } }, wallet: true } } },
    });
    if (!payment) throw new ApiError("NOT_FOUND", "Payment not found", 404);
    // Only settled (money-captured) payments are refundable. A FAILED or EXPIRED
    // payment never credited the wallet — refunding one would mint credit from
    // nothing (found by the L5 adversarial sweep). The FUND-<ref> settlement ledger
    // row is the second gate: no settlement row = no money ever moved.
    if (payment.status !== "SUCCESSFUL") {
      throw new ApiError("INVALID_STATUS", `A ${payment.status} payment cannot be refunded — only settled payments`);
    }
    const settled = await db.walletLedger.findUnique({ where: { reference: `FUND-${payment.reference}` } });
    if (!settled) {
      // Portal voucher purchases are retail SALES (no wallet credit, no FUND
      // row — sweep round 3): their reversal path is the voucher inventory
      // (revoke the sold voucher + provider console refund), not this rail.
      if (payment.purpose.startsWith("VOUCHER_PURCHASE")) {
        throw new ApiError(
          "INVALID_STATUS",
          "Portal voucher purchases are sales, not wallet funding — reverse via the voucher inventory (revoke + provider console refund)",
        );
      }
      throw new ApiError("INVALID_STATUS", "No settlement ledger row exists for this payment — nothing to refund");
    }
    if (!payment.account.wallet) throw new ApiError("NO_WALLET", "Payment account has no wallet to credit");

    // money2dp parity with the funding/payout rails (adversarial sweep follow-up):
    // the old Math.round(Number*100) silently accepted 3-decimal input as a
    // DIFFERENT amount than typed (10.999 → ₦10.99) and Number("1e999") flowed
    // in as Infinity. The guard rejects non-finite, non-positive and >2-decimal
    // entries outright; the capture cap below bounds the refund against what
    // was actually captured. Omitted amount = full-capture refund (unchanged).
    let amount: number;
    if (body.amountNaira !== undefined) {
      const parsed = money2dp(body.amountNaira);
      if (parsed === null) {
        throw new ApiError("VALIDATION", "Refund amount must be a positive number with at most 2 decimal places (kobo precision)");
      }
      amount = parsed;
    } else {
      amount = payment.amount;
    }
    if (amount > payment.amount) {
      throw new ApiError("VALIDATION", "Refund amount cannot exceed the payment amount");
    }

    // Claim loop: the unique REF ledger row is the atomic claim. A concurrent
    // refund collides on the reference and retries with a fresh Σ read, which
    // also re-evaluates the aggregate cap — two concurrent partial refunds can
    // never exceed the original capture.
    let reference = "";
    let totalAfter = 0;
    let balanceAfterKobo = 0;
    let providerOutcome = "not applicable";
    for (let attempt = 0; attempt < 6; attempt++) {
      const priorRows = (await db.walletLedger.findMany({
        where: { reference: { startsWith: `REF-${payment.reference}` } },
        select: { reference: true, amount: true },
      })).filter((r) => isRefRowFor(payment.reference, r.reference)); // boundary-safe: REF-PAY-0001234 belongs to another payment
      const alreadyRefunded = priorRows.reduce((s, r) => s + r.amount, 0);
      if (alreadyRefunded + amount > payment.amount) {
        throw new ApiError(
          "VALIDATION",
          `Refund cap exceeded: ₦${(alreadyRefunded / 100).toFixed(2)} of ₦${(payment.amount / 100).toFixed(2)} already refunded`,
        );
      }
      reference = refundLedgerReference(payment.reference, nextRefundSeq(payment.reference, priorRows.map((r) => r.reference)));
      try {
        // 1. Wallet credit — the claim itself. Deterministic sequence reference
        // so a racing duplicate can never mint a second row for the same slot.
        const result = await creditWallet({
          walletId: payment.account.wallet.id,
          amount,
          type: "REFUND",
          reference,
          note: `Refund of ${payment.reference} — ${String(body.reason ?? "approved refund")} by ${user.name}`,
          actor: user,
        });
        totalAfter = alreadyRefunded + amount;
        balanceAfterKobo = result.balanceAfter;
        // 2. Provider rail AFTER the credit (sweep round 3): a provider failure
        // now leaves the wallet refund standing (recorded, auditable, staff
        // follow-up at the provider console) instead of a provider payout with
        // no record. Order of operations is the recoverability guarantee.
        if (!["WALLET", "BANK_TRANSFER"].includes(payment.provider)) {
          try {
            const adapter = getAdapter(payment.provider);
            if (adapter.refundTransaction && adapter.isConfigured() && payment.providerRef) {
              const r = await adapter.refundTransaction(payment.providerRef, amount);
              providerOutcome = r.refunded ? `provider accepted (ref ${r.providerRef ?? "-"})` : `provider refused: ${r.reason}`;
            }
          } catch (err) {
            providerOutcome = `provider error: ${err instanceof Error ? err.message : "unknown"}`;
          }
        }
        await db.payment.update({
          where: { id: payment.id },
          data: {
            failureReason:
              totalAfter >= payment.amount
                ? `Fully refunded ₦${(totalAfter / 100).toFixed(2)} — ${String(body.reason ?? "approved refund")} (${user.name})${providerOutcome !== "not applicable" ? `; ${providerOutcome}` : ""}`
                : `Partially refunded ₦${(totalAfter / 100).toFixed(2)} of ₦${(payment.amount / 100).toFixed(2)} — ${String(body.reason ?? "approved refund")} (${user.name})${providerOutcome !== "not applicable" ? `; ${providerOutcome}` : ""}`,
          },
        });
        break;
      } catch (err) {
        if ((err as { code?: string }).code === "DUPLICATE_REFERENCE" && attempt < 5) continue;
        throw err;
      }
    }

    // 3. Terminal flip only when the WHOLE capture is refunded (sweep round 3:
    // partial refunds keep the payment refundable instead of locking the rest).
    // Guarded write: a concurrent refund that reached the same conclusion wins;
    // a count of 0 just means REFUNDED is already in place.
    if (totalAfter >= payment.amount) {
      await db.payment.updateMany({
        where: { id: payment.id, status: "SUCCESSFUL" },
        data: { status: "REFUNDED" },
      });
    }

    await audit({
      actor: user, action: "PAYMENT_REFUND", entityType: "Payment", entityId: payment.id,
      after: { reference, amountNaira: amount / 100, totalRefundedNaira: totalAfter / 100, fullyRefunded: totalAfter >= payment.amount, provider: payment.provider, providerOutcome },
    });
    await notifyAccount({
      customerAccountId: payment.customerAccountId,
      title: "Wallet refunded",
      body: `A refund of ₦${(amount / 100).toFixed(2)} for payment ${payment.reference} has been credited to your wallet.`,
      template: "WALLET_REFUNDED", relatedType: "PAYMENT", relatedId: payment.id,
      dedupeKey: reference,
      channels: ["IN_APP", "EMAIL"],
    });

    return ok({ reference, amountNaira: amount / 100, totalRefundedNaira: totalAfter / 100, fullyRefunded: totalAfter >= payment.amount, balanceNaira: balanceAfterKobo / 100, providerOutcome }, 201);
  });
}
