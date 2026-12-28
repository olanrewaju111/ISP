// GET/POST /api/payments — FR-PAY-001..008
// POST initiates a payment through the provider adapter (real Flutterwave or labelled
// simulation) with idempotency (FR-PAY-004). Settlement only happens after a verified
// provider callback (see /api/payments/flutterwave/webhook and settle.ts).
import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { requirePermission, handle, ok, ApiError, listPage, money2dp } from "@/lib/api";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { getAdapter } from "@/lib/payments";
import { maxNumericSuffix } from "@/lib/sequence";
import { isDefinitePaymentInitiationFailure, safePaymentInitiationFailure } from "@/lib/payment-errors";

export async function GET(req: NextRequest) {
  return handle(async () => {
    await requirePermission(req, "finance.read");
    const url = new URL(req.url);
    const status = url.searchParams.get("status");
    const { page, skip, take } = listPage(url.searchParams.get("page"), null, 25, 25);
    const where: Record<string, unknown> = {};
    if (status && status !== "ALL") where.status = status;
    const [total, payments] = await Promise.all([
      db.payment.count({ where }),
      db.payment.findMany({
        where,
        include: { account: { include: { customer: { select: { name: true, code: true } } } }, wallet: { select: { balance: true } } },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
    ]);
    return ok({
      total, page,
      payments: payments.map((p) => ({
        id: p.id, reference: p.reference, provider: p.provider, providerRef: p.providerRef,
        customer: p.account.customer.name, customerCode: p.account.customer.code,
        amountNaira: p.amount / 100,
        capturedAmountNaira: (p.capturedAmount ?? (p.status === "SUCCESSFUL" ? p.amount : 0)) / 100,
        refundedAmountNaira: p.refundedAmount / 100,
        refundReservedAmountNaira: p.refundReservedAmount / 100,
        purpose: p.purpose, status: p.status,
        failureReason: p.failureReason, initiatedAt: p.initiatedAt, confirmedAt: p.confirmedAt,
        walletBalanceNaira: p.wallet ? p.wallet.balance / 100 : null,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission(req, "finance.fund");
    const body = await req.json();
    if (!body.accountId || body.amountNaira === undefined || body.amountNaira === null) {
      throw new ApiError("VALIDATION", "accountId and amountNaira are required");
    }
    const amount = money2dp(body.amountNaira);
    if (amount === null) {
      throw new ApiError(
        "VALIDATION",
        "Amount must be positive, have at most 2 decimal places, and fit the payment storage limit",
      );
    }
    const acct = await db.customerAccount.findUnique({
      where: { id: String(body.accountId) },
      include: { wallet: true, customer: { select: { name: true, email: true, phone: true } } },
    });
    if (!acct) throw new ApiError("NOT_FOUND", "Customer account not found", 404);
    if (!acct.wallet) throw new ApiError("NO_WALLET", "Account has no wallet");

    const providerCode = String(body.provider ?? "FLUTTERWAVE").toUpperCase();
    const adapter = getAdapter(providerCode);
    // A client-generated key identifies one immutable funding intent.
    // Hash it and scope it to the authenticated staff user before persistence.
    const rawIdempotencyKey = req.headers.get("idempotency-key") ??
      (typeof body.idempotencyKey === "string" ? body.idempotencyKey : "");
    if (
      rawIdempotencyKey.length < 16 ||
      rawIdempotencyKey.length > 128 ||
      rawIdempotencyKey.trim() !== rawIdempotencyKey ||
      !/^[A-Za-z0-9._~-]+$/.test(rawIdempotencyKey)
    ) {
      throw new ApiError("VALIDATION", "A stable 16-128 character idempotency key is required");
    }
    const idemDigest = createHash("sha256").update(rawIdempotencyKey).digest("hex");
    const idem = `staff:${user.userId}:${idemDigest}`;
    const existing = await db.payment.findUnique({ where: { idempotencyKey: idem } });
    const replay = (candidate: NonNullable<typeof existing>) => {
      // An idempotency key identifies one immutable funding intent. Reusing it
      // for another account, wallet, amount or provider must never replay a
      // different customer's checkout/payment record.
      if (
        candidate.customerAccountId !== acct.id ||
        candidate.walletId !== acct.wallet!.id ||
        candidate.amount !== amount ||
        candidate.provider !== adapter.code ||
        candidate.purpose !== "WALLET_FUNDING" ||
        candidate.currency !== "NGN"
      ) {
        throw new ApiError(
          "IDEMPOTENCY_CONFLICT",
          "This idempotency key has already been used for a different payment request",
          409,
        );
      }
      return ok({
        payment: { id: candidate.id, reference: candidate.reference, status: candidate.status, amountNaira: candidate.amount / 100, checkoutUrl: candidate.checkoutUrl },
        deduplicated: true,
        note: candidate.status === "INITIATED" && !candidate.checkoutUrl
          ? "This funding request is still being reconciled. Do not create another payment with a new key yet."
          : undefined,
      }, 200);
    };
    if (existing) return replay(existing);
    if (!adapter.isConfigured()) {
      throw new ApiError(
        "PROVIDER_NOT_CONFIGURED",
        `${adapter.label} is not configured. ${adapter.configSummary().hint ?? "Set the provider keys in .env and restart."} Or pick a simulated provider.`,
        503,
      );
    }


    // Reference allocation is collision-recovering (sweep round 3): two clerks
    // funding concurrently raced count()+1 onto the unique PAY- reference; the
    // create now retries through P2002 like every other sequence rail.
    let payment: Awaited<ReturnType<typeof db.payment.create>> | null = null;
    let reference = "";
    for (let attempt = 0; attempt < 5 && !payment; attempt++) {
      // §43: prefix-scoped scan + maxNumericSuffix — string-desc windows reset
      // the sequence when non-numeric siblings crowd the window (live
      // HFX-S-… outage; see src/lib/sequence.ts).
      const recent = await db.payment.findMany({
        where: { reference: { startsWith: "PAY-" } },
        select: { reference: true },
      });
      const lastSeq = maxNumericSuffix(recent, "PAY-");
      reference = `PAY-${String(lastSeq + 1 + attempt).padStart(6, "0")}`;
      try {
        payment = await db.payment.create({
          data: {
            reference,
            provider: adapter.code,
            customerAccountId: acct.id,
            walletId: acct.wallet.id,
            amount,
            purpose: "WALLET_FUNDING",
            status: "INITIATED",
            idempotencyKey: idem,
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== "P2002") throw err;
        // A concurrent request may have claimed this idempotency key after
        // the preflight read. Replay only if its immutable intent matches;
        // otherwise return 409 rather than a misleading reference-allocation 503.
        const idemWinner = await db.payment.findUnique({ where: { idempotencyKey: idem } });
        if (idemWinner) return replay(idemWinner);
      }
    }
    if (!payment) throw new ApiError("VALIDATION", "Could not allocate a payment reference — try again", 503);

    // FR-PAY-001: provider call happens after the record exists so provider
    // responses (including failures) stay reconcilable (FR-PAY-007).
    let initiation;
    try {
      initiation = await adapter.initiate({
        reference,
        amount,
        currency: "NGN",
        purpose: "WALLET_FUNDING",
        customer: { name: acct.customer.name, email: acct.customer.email, phone: acct.customer.phone },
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
        actor: user,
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
      });
      throw new ApiError(failure.code, failure.publicMessage, 502);
    }

    const updated = await db.payment.update({
      where: { id: payment.id },
      data: {
        providerRef: initiation.providerRef,
        checkoutUrl: initiation.checkoutUrl ?? null,
        status: "PENDING",
      },
    });
    await audit({
      actor: user,
      action: "PAYMENT_INITIATE",
      entityType: "Payment",
      entityId: payment.id,
      after: {
        reference, amount, provider: adapter.code, providerMode: initiation.mode,
        providerRef: initiation.providerRef,
      },
    });
    return ok({
      payment: {
        id: updated.id,
        reference: updated.reference,
        status: updated.status,
        amountNaira: amount / 100,
        provider: adapter.code,
        providerMode: initiation.mode,
        providerRef: initiation.providerRef,
        checkoutUrl: initiation.checkoutUrl ?? null,
      },
      providerHint: adapter.configSummary().hint ?? null,
    }, 201);
  });
}
