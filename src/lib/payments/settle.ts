// Settlement engine — the ONLY code path that moves money from a provider payment
// into a wallet (FR-PAY-002/003, FR-WAL-004/006). Used by:
//   - the Flutterwave webhook (after adapter verification), source "FLW_WEBHOOK"
//   - the console simulated confirmation, source "CONSOLE_SIMULATION"
// Idempotent: repeated calls for a settled payment are no-ops (FR-PAY-004).
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { creditWallet } from "@/lib/wallet";
import type { SessionUser } from "@/lib/auth";

export const FINAL_STATUSES = ["SUCCESSFUL", "FAILED", "EXPIRED", "REVERSED", "REFUNDED"] as const;

export type SettlementResult = {
  reference: string;
  status: string;
  deduplicated: boolean;
  balanceAfter?: number;
};

export async function settlePayment(opts: {
  reference: string;
  outcome: "SUCCESSFUL" | "FAILED" | "EXPIRED";
  source: string; // FLW_WEBHOOK | CONSOLE_SIMULATION | ...
  failureReason?: string;
  providerRef?: string; // real provider transaction id from verification
  actor?: SessionUser | null; // null for webhook/system paths (actorType SYSTEM)
  correlationId?: string;
  /**
   * Only paths that VERIFIED the money with the provider server-to-server (the
   * Flutterwave webhook after verifyTransaction) may rescue a FAILED/EXPIRED
   * payment. Console confirmation never sets this — a staff button cannot mint
   * credit for a payment the provider declined (adversarial sweep finding).
   */
  allowRescue?: boolean;
}): Promise<SettlementResult> {
  const payment = await db.payment.findUnique({ where: { reference: opts.reference } });
  if (!payment) {
    const e = new Error(`Payment ${opts.reference} not found`) as Error & { code?: string; status?: number };
    e.code = "NOT_FOUND";
    e.status = 404;
    throw e;
  }

  // Terminal dedupe — but a verified SUCCESS may RESCUE a payment a race wrongly
  // expired/failed (money actually left the provider, so the wallet must be credited;
  // the FUND-<ref> unique ledger row below makes re-credit impossible). Only
  // REFUNDED/REVERSED (money already returned) stay hard-deduplicated.
  if (payment.status === "SUCCESSFUL" || payment.status === "REFUNDED" || payment.status === "REVERSED") {
    // FR-PAY-004 / FR-WAL-006: duplicate notifications never double-credit
    return { reference: payment.reference, status: payment.status, deduplicated: true };
  }

  // Adversarial sweep: FAILED/EXPIRED fell through to the credit below, so a
  // console "confirm" could mint wallet credit for money the provider DECLINED.
  // Only verified-rescue paths (allowRescue) may settle a terminal-declined
  // payment to SUCCESSFUL; everything else is refused.
  if ((payment.status === "FAILED" || payment.status === "EXPIRED") && !opts.allowRescue) {
    const e = new Error(
      `A ${payment.status} payment cannot be confirmed — the money was never captured. Only the verified provider webhook may rescue it.`,
    ) as Error & { code?: string; status?: number };
    e.code = "INVALID_STATUS";
    e.status = 400;
    throw e;
  }

  if (opts.outcome !== "SUCCESSFUL") {
    // Guarded terminal write: only a payment still awaiting settlement can be
    // expired/failed. If a concurrent verified SUCCESS landed between our read and
    // this write, count is 0 and we surface the settled status (never overwrite a
    // credited wallet back to FAILED — that re-enabled a double payout).
    const done = await db.payment.updateMany({
      where: { id: payment.id, status: { in: ["INITIATED", "PENDING"] } },
      data: {
        status: opts.outcome,
        failureReason: opts.failureReason ?? (opts.outcome === "FAILED" ? "Declined by provider" : "Payment window elapsed"),
        providerRef: opts.providerRef ?? payment.providerRef,
      },
    });
    if (done.count === 0) {
      const current = await db.payment.findUnique({ where: { id: payment.id } });
      return { reference: payment.reference, status: current?.status ?? payment.status, deduplicated: true };
    }
    // Sweep round 3: a portal purchase that never settles releases its
    // initiation-time stock reservation — the RESERVED unit goes back to
    // central stock so the next buyer can take it. The walk-in promo
    // redemption reserved at initiation frees up the same way (the cap
    // counts against intent; an unpaid intent must not consume it).
    if (payment.purpose.startsWith("VOUCHER_PURCHASE")) {
      const { releasePortalReservation, releaseWalkinReservation } = await import("@/lib/hotspot-purchase");
      await releasePortalReservation(payment.reference).catch(() => {});
      await releaseWalkinReservation(payment.reference).catch(() => {});
    }
    await audit({
      actor: opts.actor ?? null,
      action: "PAYMENT_CALLBACK",
      entityType: "Payment",
      entityId: payment.id,
      before: { status: payment.status },
      after: { status: opts.outcome, source: opts.source },
      source: opts.source,
      correlationId: opts.correlationId,
    });
    return { reference: payment.reference, status: opts.outcome, deduplicated: false };
  }

  // Trusted + verified confirmation -> atomic idempotent credit (FR-WAL-004/006).
  // Sweep round 3 (sale-vs-funding): a portal plan purchase (VOUCHER_PURCHASE:…)
  // is a RETAIL SALE of a voucher, not wallet funding. The old flow credited the
  // shared walk-in wallet AND sold the voucher — double-booking the value on a
  // login-less account (unspendable balance, growing funding liability while the
  // sale was never recognised as revenue). Portal sales settle with NO wallet
  // credit and no FUND-<ref> ledger row: the refund gate correctly treats them
  // as sales (reverse via the voucher inventory, not the wallet refund rail).
  const isPortalSale = payment.purpose.startsWith("VOUCHER_PURCHASE");
  let result: { balanceAfter: number; ledgerId: string } | null = null;
  if (!isPortalSale) {
    try {
      result = await creditWallet({
        walletId: payment.walletId!,
        amount: payment.amount,
        type: "FUNDING",
        reference: `FUND-${payment.reference}`,
        note: `Wallet funding via ${payment.provider} (${payment.reference})`,
        actor: opts.actor ?? null,
        correlationId: opts.correlationId,
      });
    } catch (err) {
      // Concurrent duplicate deliveries race here: the first credit wins the unique
      // FUND-<reference> ledger row (FR-WAL-005) and the loser must surface an
      // idempotent no-op, not an error (FR-PAY-004). The money moved exactly once.
      if ((err as { code?: string }).code === "DUPLICATE_REFERENCE") {
        return { reference: payment.reference, status: "SUCCESSFUL", deduplicated: true };
      }
      throw err;
    }
  }
  const updated = await db.payment.updateMany({
    where: { id: payment.id, status: { in: ["INITIATED", "PENDING", "FAILED", "EXPIRED"] } },
    data: { status: "SUCCESSFUL", confirmedAt: new Date(), providerRef: opts.providerRef ?? payment.providerRef },
  });
  if (updated.count === 0) {
    // A concurrent refund flipped the payment to REFUNDED between our credit and
    // this claim — never resurrect it back to SUCCESSFUL (that re-opened a
    // refund cycle). Surface the terminal status; the FUND ledger row stays as
    // the append-only record.
    const current = await db.payment.findUnique({ where: { id: payment.id } });
    return { reference: payment.reference, status: current?.status ?? "SUCCESSFUL", deduplicated: true, balanceAfter: result?.balanceAfter };
  }
  if (!isPortalSale) {
    await db.notification
      .create({
        data: {
          audienceType: "CUSTOMER",
          customerAccountId: payment.customerAccountId,
          channel: "IN_APP",
          template: "WALLET_FUNDED",
          title: "Wallet funded",
          body: `Your wallet was credited with ₦${(payment.amount / 100).toLocaleString()}. New balance: ₦${(result!.balanceAfter / 100).toLocaleString()}.`,
          status: "SENT",
          dedupeKey: `FUND-${payment.reference}`,
          relatedType: "PAYMENT",
          relatedId: payment.id,
        },
      })
      .catch(() => {
        /* duplicate dedupeKey — skip (FR-NTF-006) */
      });
  }
  await audit({
    actor: opts.actor ?? null,
    action: "PAYMENT_SETTLED",
    entityType: "Payment",
    entityId: payment.id,
    before: { status: payment.status },
    after: { status: "SUCCESSFUL", portalSale: isPortalSale, balanceAfter: result?.balanceAfter ?? null, source: opts.source, providerRef: opts.providerRef ?? null },
    source: opts.source,
    correlationId: opts.correlationId,
  });

  // Portal plan purchase (VOUCHER_PURCHASE:<product>): the verified settlement
  // IS the sale — sell one unit of central stock of the paid plan to the
  // walk-in account (see src/lib/hotspot-purchase.ts). Best-effort here: a
  // failure is audited (PORTAL_ACTIVATION_FAILED) and MUST NOT fail the
  // webhook ack (the provider would retry; settlement itself is already
  // complete and idempotent). The status poll self-heals any missed activation,
  // so the buyer can never be stranded between a credit and an entitlement.
  // Lazy import breaks the static cycle (settle -> hotspot-purchase -> payments/index -> settle).
  if (payment.purpose.startsWith("VOUCHER_PURCHASE")) {
    try {
      const { activatePortalVoucher } = await import("@/lib/hotspot-purchase");
      await activatePortalVoucher(payment.reference);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Sweep round 3 — honest reversal: with initiation-time reservations this
      // is a near-impossible edge (the unit was pinned before money moved), but
      // if the reserved unit vanished (manual meddling, released-rescue race),
      // the payment MUST NOT sit SUCCESSFUL with neither a code nor a refund
      // path. REVERSED is a terminal settle status the refund rail and the
      // finance exception report already understand.
      if (code === "NO_STOCK") {
        await db.payment.updateMany({
          where: { id: payment.id, status: "SUCCESSFUL" },
          data: {
            status: "REVERSED",
            failureReason: `Central stock exhausted after payment — refund owed to the walk-in (providerRef ${payment.providerRef ?? "n/a"}); reverse at the provider console`,
          },
        });
        await audit({
          actor: opts.actor ?? null,
          action: "PAYMENT_VOUCHER_SALE_REVERSED",
          entityType: "Payment",
          entityId: payment.id,
          after: { reference: payment.reference, reason: (err as Error).message.slice(0, 300) },
          source: opts.source,
          correlationId: opts.correlationId,
        }).catch(() => {});
        return { reference: payment.reference, status: "REVERSED", deduplicated: false };
      }
      await audit({
        actor: opts.actor ?? null,
        action: "PORTAL_ACTIVATION_FAILED",
        entityType: "Payment",
        entityId: payment.id,
        after: { reference: payment.reference, reason: (err as Error).message.slice(0, 300) },
        source: opts.source,
        correlationId: opts.correlationId,
      }).catch(() => {});
    }
  }

  return { reference: payment.reference, status: "SUCCESSFUL", deduplicated: false, balanceAfter: result?.balanceAfter };
}
