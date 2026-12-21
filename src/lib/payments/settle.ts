// Settlement engine — the only path that moves verified provider payments
// into customer wallets. Payment claim, wallet ledger and audit are atomic.
import { db } from "@/lib/db";
import { audit, auditInTx, newCorrelationId } from "@/lib/audit";
import { creditWalletInTx } from "@/lib/wallet";
import type { SessionUser } from "@/lib/auth";

export const FINAL_STATUSES = ["SUCCESSFUL", "FAILED", "EXPIRED", "REVERSED", "REFUNDED"] as const;

const MAX_KOBO = 2_147_483_647;
const FUNDING_PREFIX = "FUND-";
const PORTAL_PREFIX = "VOUCHER_PURCHASE";

export type SettlementResult = {
  reference: string;
  status: string;
  deduplicated: boolean;
  balanceAfter?: number;
};

function settlementError(code: string, message: string, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function validateSource(source: string, provider: string, outcome: string) {
  const allowed: Record<string, string[]> = {
    FLW_WEBHOOK: ["FLUTTERWAVE"],
    OPAY_WEBHOOK: ["OPAY"],
    CONSOLE_SIMULATION: ["BANK_TRANSFER", "MOCK"],
  };

  if (!allowed[source]?.includes(provider)) {
    throw settlementError("SETTLEMENT_SOURCE_MISMATCH", `Source ${source} is not authorised to settle provider ${provider}`, 403);
  }

  if (source !== "CONSOLE_SIMULATION" && outcome !== "SUCCESSFUL") {
    throw settlementError("UNVERIFIED_PROVIDER_OUTCOME", "Provider webhooks may only settle verified successful payments");
  }
}

type FundingLedger = {
  walletId: string;
  direction: string;
  amount: number;
  type: string;
  status: string;
};

function verifyFundingLedger(
  ledger: FundingLedger | null,
  payment: {
    walletId: string | null;
    amount: number;
  },
): asserts ledger is FundingLedger {
  if (
    !ledger ||
    !payment.walletId ||
    ledger.walletId !== payment.walletId ||
    ledger.direction !== "CREDIT" ||
    ledger.amount !== payment.amount ||
    ledger.type !== "FUNDING" ||
    ledger.status !== "COMMITTED"
  ) {
    throw settlementError(
      "SETTLEMENT_LEDGER_INTEGRITY",
      "Payment funding ledger is missing or does not match the payment. Manual reconciliation is required.",
      409,
    );
  }
}

export async function settlePayment(opts: {
  reference: string;
  outcome: "SUCCESSFUL" | "FAILED" | "EXPIRED";
  source: string;
  failureReason?: string;
  providerRef?: string;
  capturedAmount?: number; // verified captured amount in kobo
  actor?: SessionUser | null;
  correlationId?: string;
  allowRescue?: boolean;
}): Promise<SettlementResult> {
  const reference = typeof opts.reference === "string" ? opts.reference.trim() : "";
  if (!reference || reference.length > 128) {
    throw settlementError("INVALID_REFERENCE", "A valid payment reference is required");
  }

  const correlationId = opts.correlationId ?? newCorrelationId("pay");
  const providerRef = opts.providerRef?.trim() || undefined;

  const capturedAmount = opts.capturedAmount;
  if (
    capturedAmount !== undefined &&
    (!Number.isSafeInteger(capturedAmount) ||
      capturedAmount <= 0 ||
      capturedAmount > MAX_KOBO)
  ) {
    throw settlementError(
      "INVALID_CAPTURED_AMOUNT",
      "Verified captured amount must be a positive whole-kobo amount",
    );
  }


  const txResult = await db.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { reference } });
    if (!payment) {
      throw settlementError("NOT_FOUND", `Payment ${reference} not found`, 404);
    }

    if (
      capturedAmount !== undefined &&
      capturedAmount !== payment.amount
    ) {
      throw settlementError(
        "SETTLEMENT_AMOUNT_MISMATCH",
        "Captured amount differs from initiated amount; refund reconciliation is required",
        409,
      );
    }

    validateSource(opts.source, payment.provider, opts.outcome);

    const isProviderWebhook = opts.source === "FLW_WEBHOOK" || opts.source === "OPAY_WEBHOOK";
    const allowRescue = opts.allowRescue === true && isProviderWebhook && opts.outcome === "SUCCESSFUL";

    if (opts.allowRescue && !allowRescue) {
      throw settlementError("RESCUE_NOT_AUTHORISED", "Only a verified provider webhook may rescue a failed or expired payment", 403);
    }

    if (isProviderWebhook && opts.outcome === "SUCCESSFUL" && !providerRef) {
      throw settlementError("PROVIDER_REFERENCE_REQUIRED", "Verified provider settlement requires a provider transaction reference");
    }

    if (
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0 ||
      payment.amount > MAX_KOBO ||
      payment.currency !== "NGN"
    ) {
      throw settlementError("INVALID_PAYMENT_AMOUNT", "Payment amount or currency is invalid", 409);
    }

    const isPortalCandidate = payment.purpose.startsWith(PORTAL_PREFIX);
    let productCode: string | null = null;

    if (isPortalCandidate) {
      const portal = await import("@/lib/hotspot-purchase");
      productCode = portal.productFromPurpose(payment.purpose);
      if (!productCode) {
        throw settlementError("INVALID_PAYMENT_PURPOSE", "Portal purchase purpose is malformed", 409);
      }
    }

    const isPortalSale = productCode !== null;

    if (payment.status === "REFUNDED" || payment.status === "REVERSED") {
      return {
        result: { reference, status: payment.status, deduplicated: true } as SettlementResult,
        payment,
        isPortalSale,
        settledNow: false,
      };
    }

    const ledgerReference = `${FUNDING_PREFIX}${reference}`;

    // A SUCCESSFUL payment must have its matching funding ledger, unless it is
    // a portal sale. Never silently accept a missing or mismatched ledger.
    if (payment.status === "SUCCESSFUL") {
      let balanceAfter: number | undefined;
      if (!isPortalSale) {
        const ledger = await tx.walletLedger.findUnique({ where: { reference: ledgerReference } });
        verifyFundingLedger(ledger, payment);
        balanceAfter = ledger.balanceAfter;
      }

      return {
        result: { reference, status: "SUCCESSFUL", deduplicated: true, balanceAfter } as SettlementResult,
        payment,
        isPortalSale,
        settledNow: false,
      };
    }

    if (opts.outcome !== "SUCCESSFUL") {
      if (payment.status === "FAILED" || payment.status === "EXPIRED") {
        return {
          result: { reference, status: payment.status, deduplicated: true } as SettlementResult,
          payment,
          isPortalSale,
          settledNow: false,
        };
      }

      const failureReason = (opts.failureReason ?? (
        opts.outcome === "FAILED" ? "Declined by provider" : "Payment window elapsed"
      )).slice(0, 300);

      const updated = await tx.payment.updateMany({
        where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] } },
        data: {
          status: opts.outcome,
          failureReason,
          providerRef: providerRef ?? payment.providerRef,
        },
      });

      if (updated.count !== 1) {
        const current = await tx.payment.findUnique({ where: { id: payment.id } });
        return {
          result: { reference, status: current?.status ?? payment.status, deduplicated: true } as SettlementResult,
          payment,
          isPortalSale,
          settledNow: false,
        };
      }

      await auditInTx(tx, {
        actor: opts.actor ?? null,
        action: "PAYMENT_CALLBACK",
        entityType: "Payment",
        entityId: payment.id,
        before: { status: payment.status },
        after: { status: opts.outcome, source: opts.source, failureReason },
        source: opts.source,
        correlationId,
      });

      return {
        result: { reference, status: opts.outcome, deduplicated: false } as SettlementResult,
        payment,
        isPortalSale,
        settledNow: true,
      };
    }

    if ((payment.status === "FAILED" || payment.status === "EXPIRED") && !allowRescue) {
      throw settlementError(
        "INVALID_STATUS",
        `A ${payment.status} payment cannot be confirmed without a verified provider rescue`,
      );
    }

    if (!["INITIATED", "PENDING", "FAILED", "EXPIRED"].includes(payment.status)) {
      throw settlementError("INVALID_STATUS", `Payment status ${payment.status} cannot be settled`, 409);
    }

    // Claim the payment before crediting. This guarded write serialises competing
    // settlement attempts; the entire transaction rolls back if later work fails.
    const claim = await tx.payment.updateMany({
      where: {
        id: payment.id,
        status: allowRescue
          ? { in: ["INITIATED", "PENDING", "FAILED", "EXPIRED"] }
          : { in: ["INITIATED", "PENDING"] },
      },
      data: {
        status: "SUCCESSFUL",
        confirmedAt: new Date(),
        capturedAmount: capturedAmount ?? payment.capturedAmount ?? payment.amount,
        providerRef: providerRef ?? payment.providerRef,
        failureReason: null,
      },
    });

    if (claim.count !== 1) {
      const current = await tx.payment.findUnique({ where: { id: payment.id } });

      if (current?.status === "SUCCESSFUL") {
        let balanceAfter: number | undefined;
        if (!isPortalSale) {
          const ledger = await tx.walletLedger.findUnique({ where: { reference: ledgerReference } });
          verifyFundingLedger(ledger, current);
          balanceAfter = ledger.balanceAfter;
        }

        return {
          result: { reference, status: "SUCCESSFUL", deduplicated: true, balanceAfter } as SettlementResult,
          payment: current,
          isPortalSale,
          settledNow: false,
        };
      }

      return {
        result: { reference, status: current?.status ?? payment.status, deduplicated: true } as SettlementResult,
        payment: current ?? payment,
        isPortalSale,
        settledNow: false,
      };
    }

    let balanceAfter: number | undefined;

    if (!isPortalSale) {
      if (!payment.walletId) {
        throw settlementError("WALLET_REQUIRED", "Wallet funding payment has no wallet", 409);
      }

      const wallet = await tx.wallet.findUnique({ where: { id: payment.walletId } });

      if (
        !wallet ||
        wallet.customerAccountId !== payment.customerAccountId ||
        wallet.agentId !== null
      ) {
        throw settlementError("WALLET_OWNERSHIP_MISMATCH", "Payment wallet does not belong to the paying customer", 409);
      }

      if (wallet.status !== "ACTIVE" || wallet.currency !== "NGN") {
        throw settlementError("WALLET_UNAVAILABLE", "Customer wallet is inactive or has an unsupported currency", 409);
      }

      const existingLedger = await tx.walletLedger.findUnique({ where: { reference: ledgerReference } });

      if (existingLedger) {
        verifyFundingLedger(existingLedger, payment);
        balanceAfter = existingLedger.balanceAfter;
      } else {
        const credited = await creditWalletInTx(tx, {
          walletId: payment.walletId,
          amount: payment.amount,
          type: "FUNDING",
          reference: ledgerReference,
          note: `Wallet funding via ${payment.provider} (${reference})`,
        });
        balanceAfter = credited.balanceAfter;
      }
    }

    await auditInTx(tx, {
      actor: opts.actor ?? null,
      action: "PAYMENT_SETTLED",
      entityType: "Payment",
      entityId: payment.id,
      before: { status: payment.status },
      after: {
        status: "SUCCESSFUL",
        portalSale: isPortalSale,
        balanceAfter: balanceAfter ?? null,
        source: opts.source,
        providerRef: providerRef ?? payment.providerRef ?? null,
      },
      source: opts.source,
      correlationId,
    });

    return {
      result: { reference, status: "SUCCESSFUL", deduplicated: false, balanceAfter } as SettlementResult,
      payment,
      isPortalSale,
      settledNow: true,
    };
  });

  const { result, payment, isPortalSale, settledNow } = txResult;

  if (!settledNow) return result;

  if (result.status === "FAILED" || result.status === "EXPIRED") {
    if (isPortalSale) {
      const { releasePortalReservation, releaseWalkinReservation } = await import("@/lib/hotspot-purchase");
      await releasePortalReservation(reference).catch(() => {});
      await releaseWalkinReservation(reference).catch(() => {});
    }
    return result;
  }

  if (!isPortalSale && result.balanceAfter !== undefined) {
    await db.notification.create({
      data: {
        audienceType: "CUSTOMER",
        customerAccountId: payment.customerAccountId,
        channel: "IN_APP",
        template: "WALLET_FUNDED",
        title: "Wallet funded",
        body: `Your wallet was credited with ₦${(payment.amount / 100).toLocaleString()}. New balance: ₦${(result.balanceAfter / 100).toLocaleString()}.`,
        status: "SENT",
        dedupeKey: `FUND-${reference}`,
        relatedType: "PAYMENT",
        relatedId: payment.id,
      },
    }).catch(() => {
      // Notification is best-effort; financial settlement is already committed.
    });
  }

  if (isPortalSale) {
    try {
      const { activatePortalVoucher } = await import("@/lib/hotspot-purchase");
      await activatePortalVoucher(reference);
    } catch (err) {
      const code = (err as { code?: string }).code;

      if (code === "NO_STOCK") {
        await db.$transaction(async (tx) => {
          const changed = await tx.payment.updateMany({
            where: { id: payment.id, status: "SUCCESSFUL" },
            data: {
              status: "REVERSED",
              failureReason: `Central stock exhausted after payment — refund owed; reverse at provider console (${providerRef ?? payment.providerRef ?? "provider reference unavailable"})`,
            },
          });

          if (changed.count === 1) {
            await auditInTx(tx, {
              actor: opts.actor ?? null,
              action: "PAYMENT_VOUCHER_SALE_REVERSED",
              entityType: "Payment",
              entityId: payment.id,
              after: { reference, reason: err instanceof Error ? err.message.slice(0, 300) : "NO_STOCK" },
              source: opts.source,
              correlationId,
            });
          }
        });

        return { reference, status: "REVERSED", deduplicated: false };
      }

      await audit({
        actor: opts.actor ?? null,
        action: "PORTAL_ACTIVATION_FAILED",
        entityType: "Payment",
        entityId: payment.id,
        after: { reference, reason: err instanceof Error ? err.message.slice(0, 300) : "Unknown activation error" },
        source: opts.source,
        correlationId,
      }).catch(() => {});
    }
  }

  return result;
}
