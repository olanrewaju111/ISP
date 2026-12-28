// POST /api/mobile/wallet/fund — Fund wallet (UI-UX §6.8) through the provider
// adapter (FR-PAY-001). Returns a hosted checkout link for real providers
// (Flutterwave); simulated providers create a console-confirmable PENDING payment.
// Settlement happens ONLY after a verified provider callback (FR-PAY-002/003).
import { NextRequest } from "next/server";
import { handle, ok, ApiError, money2dp } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { getAdapter } from "@/lib/payments";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { isDefinitePaymentInitiationFailure, safePaymentInitiationFailure } from "@/lib/payment-errors";

const MAX_FUND_NAIRA = 1_000_000; // Int(4-byte) kobo column guard + provider sanity

export async function POST(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    // Adversarial sweep: fund initiation previously had NO rate limit — a stolen
    // token could mint unbounded INITIATED/PENDING payments and hammer the live
    // provider API. Two buckets: per-IP (spoofable) + per-account (authoritative).
    await enforceRateLimitStrict(`fund-ip:${clientIp(req)}`, 10);
    await enforceRateLimitStrict(`fund-acct:${ctx.account.id}`, 5);
    const body = await req.json();
    const amountKobo = money2dp(body.amountNaira);
    if (amountKobo === null) {
      throw new ApiError(
        "VALIDATION",
        "amountNaira must be positive and have at most 2 decimal places",
      );
    }
    if (amountKobo < 10_000) {
      throw new ApiError("VALIDATION", "Minimum funding amount is ₦100");
    }
    if (amountKobo > MAX_FUND_NAIRA * 100) {
      throw new ApiError(
        "VALIDATION",
        `Maximum funding amount is ₦${MAX_FUND_NAIRA.toLocaleString()} per transaction`,
      );
    }
    const amountNaira = amountKobo / 100;

    const wallet = await db.wallet.findUnique({ where: { customerAccountId: ctx.account.id } });
    if (!wallet) throw new ApiError("NO_WALLET", "Account has no wallet", 400);

    const providerCode = String(body.provider ?? "FLUTTERWAVE").toUpperCase();
    const adapter = getAdapter(providerCode);
    if (!adapter.isConfigured()) {
      throw new ApiError("PROVIDER_NOT_CONFIGURED", `${adapter.label} is not configured yet. Set the provider secret in .env and restart, or pick another channel.`, 503);
    }

    const seq = await db.payment.count() + 1;
    const idem = `mobile-${ctx.account.id}-${amountNaira}-${String(body.idempotencyKey ?? Date.now()).slice(0, 80)}`;

    const replay = (p: { reference: string; status: string; checkoutUrl: string | null }) =>
      ok({ payment: { reference: p.reference, status: p.status, checkoutUrl: p.checkoutUrl }, deduplicated: true });

    const existing = await db.payment.findUnique({ where: { idempotencyKey: idem } });
    if (existing) return replay(existing);

    // Reference generation races (two concurrent count()+1) hit the unique
    // constraint — retry with a suffix so a legit concurrent fund never 500s.
    let payment: Awaited<ReturnType<typeof db.payment.create>> | null = null;
    for (let attempt = 0; attempt < 3 && !payment; attempt++) {
      const reference = `PAY-${String(seq + attempt).padStart(6, "0")}`;
      try {
        payment = await db.payment.create({
          data: {
            reference,
            provider: adapter.code,
            customerAccountId: ctx.account.id,
            walletId: wallet.id,
            amount: amountKobo,
            purpose: "WALLET_FUNDING",
            status: "INITIATED",
            idempotencyKey: idem,
          },
        });
      } catch (err) {
        // Concurrent same-idempotency-key request won the unique race (adversarial
        // sweep robustness finding) — replay the winner instead of a 500.
        const e = err as { code?: string };
        if (e?.code === "P2002") {
          const winner = await db.payment.findUnique({ where: { idempotencyKey: idem } });
          if (winner) return replay(winner);
          continue; // reference collision with a different idempotency key — retry
        }
        throw err;
      }
    }
    if (!payment) throw new ApiError("PROVIDER_ERROR", "Could not allocate a payment reference, please retry", 503);
    const reference = payment.reference;

    let initiation;
    try {
      initiation = await adapter.initiate({
        reference,
        amount: payment.amount,
        currency: "NGN",
        purpose: "WALLET_FUNDING",
        customer: { name: ctx.account.customer.name, email: ctx.portalUser.email, phone: ctx.portalUser.phone ?? ctx.account.customer.phone },
        redirectUrl: body.redirectUrl ? String(body.redirectUrl) : "/",
      });
    } catch (err) {
      const failure = safePaymentInitiationFailure(err);
      const definiteFailure = isDefinitePaymentInitiationFailure(failure.code);
      if (definiteFailure) {
        await db.payment.update({
          where: { id: payment.id },
          data: { status: "FAILED", failureReason: failure.failureReason },
        });
      }
      await audit({
        actor: null,
        action: definiteFailure ? "PAYMENT_INITIATE_FAILED" : "PAYMENT_INITIATION_OUTCOME_UNKNOWN",
        entityType: "Payment",
        entityId: payment.id,
        after: {
          reference,
          provider: adapter.code,
          errorCode: failure.code,
          errorClass: failure.errorClass,
          status: definiteFailure ? "FAILED" : "INITIATED",
          requiresReconciliation: !definiteFailure,
        },
        source: "customer_app",
      });
      throw new ApiError(failure.code, failure.publicMessage, 502);
    }

    await db.payment.update({
      where: { id: payment.id },
      data: { providerRef: initiation.providerRef, checkoutUrl: initiation.checkoutUrl ?? null, status: "PENDING" },
    });
    await audit({
      actor: null,
      action: "PAYMENT_INITIATE",
      entityType: "Payment",
      entityId: payment.id,
      after: { reference, amount: payment.amount, provider: adapter.code, by: ctx.portalUser.email, providerMode: initiation.mode },
      source: "customer_app",
    });
    return ok({
      payment: {
        reference,
        amountNaira,
        status: "PENDING",
        provider: adapter.code,
        providerMode: initiation.mode,
        checkoutUrl: initiation.checkoutUrl ?? null,
      },
      note: initiation.checkoutUrl
        ? "Complete the payment on the provider page. Your wallet is credited after the provider callback is verified (FR-PAY-003)."
        : "Payment is pending; staff confirm simulated provider callbacks from the finance console.",
    }, 201);
  });
}
