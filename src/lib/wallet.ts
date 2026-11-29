// Wallet engine — TAD §8, FR-WAL-001..015
// Atomic debit (FR-WAL-007), insufficient-funds rejection (FR-WAL-008),
// unique references + duplicate protection (FR-WAL-005/006),
// append-only ledger (§12: financial records never silently overwritten).
// Stage 3 A1: the same ledger machinery also backs agent prepaid balances —
// AGENT_FUNDING credits and AGENT_STOCK debits (review theme A decision 1;
// no credit terms in v1). Wallet rows are owner-polymorphic: customerAccountId
// for subscribers, agentId for agents — exactly one owner per wallet.
import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { audit, newCorrelationId } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Prisma } from "@prisma/client";

export type LedgerType = "FUNDING" | "PURCHASE" | "RENEWAL" | "ADJUSTMENT" | "REFUND" | "REVERSAL" | "VOUCHER_SALE" | "AGENT_FUNDING" | "AGENT_STOCK";

export class WalletError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Atomic wallet debit. Runs in a single Prisma transaction with a guarded
 * update so concurrent debits cannot overdraw (FR-WAL-007/008, TAD §8.2).
 */
export async function debitWallet(opts: {
  walletId: string;
  amount: number; // kobo, must be > 0
  type: LedgerType;
  reference: string;
  note?: string;
  actor?: SessionUser | null;
  correlationId?: string;
}): Promise<{ balanceAfter: number; ledgerId: string }> {
  if (opts.amount <= 0) throw new WalletError("INVALID_AMOUNT", "Debit amount must be positive");
  const correlation = opts.correlationId ?? newCorrelationId("wal");
  const result = await db.$transaction(async (tx) => debitWalletInTx(tx, opts));

  await audit({
    actor: opts.actor ?? null, action: `WALLET_${opts.type}`, entityType: "Wallet", entityId: opts.walletId,
    after: { amount: opts.amount, type: opts.type, reference: opts.reference, balanceAfter: result.balanceAfter },
    correlationId: correlation,
  });
  return result;
}

/** Transaction-scoped debit core — shared by debitWallet and multi-step money
 *  flows that must move money and business state in ONE transaction (e.g. the
 *  Stage 3 wholesale purchase: wallet debit + inventory transfer atomically).
 *  Same guards as debitWallet: FR-WAL-005 duplicate reference, FR-WAL-007
 *  guarded decrement, FR-WAL-008 insufficient-funds rejection. No audit row —
 *  the caller's own audit trail covers the composite event; the ledger row
 *  itself is the append-only financial record. */
export async function debitWalletInTx(
  tx: Prisma.TransactionClient,
  opts: { walletId: string; amount: number; type: LedgerType; reference: string; note?: string },
): Promise<{ balanceAfter: number; ledgerId: string }> {
  if (opts.amount <= 0) throw new WalletError("INVALID_AMOUNT", "Debit amount must be positive");
  // Duplicate-reference guard (FR-WAL-005)
  const existing = await tx.walletLedger.findUnique({ where: { reference: opts.reference } });
  if (existing) throw new WalletError("DUPLICATE_REFERENCE", `Ledger reference ${opts.reference} already exists`);

  // Guarded atomic debit: update only if balance sufficient
  const updated = await tx.wallet.updateMany({
    where: { id: opts.walletId, balance: { gte: opts.amount }, status: "ACTIVE" },
    data: { balance: { decrement: opts.amount }, totalSpent: { increment: opts.amount } },
  });
  if (updated.count === 0) {
    const w = await tx.wallet.findUnique({ where: { id: opts.walletId } });
    if (!w) throw new WalletError("WALLET_NOT_FOUND", "Wallet not found");
    if (w.status !== "ACTIVE") throw new WalletError("WALLET_INACTIVE", "Wallet is not active");
    throw new WalletError("INSUFFICIENT_FUNDS", `Insufficient funds: balance ${(w.balance / 100).toFixed(2)} < required ${(opts.amount / 100).toFixed(2)}`);
  }
  const w = await tx.wallet.findUnique({ where: { id: opts.walletId } });
  const balanceAfter = w!.balance;
  const ledger = await tx.walletLedger.create({
    data: {
      walletId: opts.walletId, direction: "DEBIT", amount: opts.amount, balanceAfter,
      type: opts.type, reference: opts.reference, note: opts.note ?? null,
    },
  });
  return { balanceAfter, ledgerId: ledger.id };
}

/** Wallet credit — used by funding confirmation, refunds and approved adjustments. */
export async function creditWallet(opts: {
  walletId: string;
  amount: number;
  type: LedgerType;
  reference: string;
  note?: string;
  actor?: SessionUser | null;
  correlationId?: string;
}): Promise<{ balanceAfter: number; ledgerId: string }> {
  if (opts.amount <= 0) throw new WalletError("INVALID_AMOUNT", "Credit amount must be positive");
  const correlation = opts.correlationId ?? newCorrelationId("wal");
  const result = await db.$transaction(async (tx) => creditWalletInTx(tx, opts));
  await audit({
    actor: opts.actor ?? null, action: `WALLET_${opts.type}`, entityType: "Wallet", entityId: opts.walletId,
    after: { amount: opts.amount, type: opts.type, reference: opts.reference, balanceAfter: result.balanceAfter },
    correlationId: correlation,
  });
  return result;
}

/** Transaction-scoped credit core — see debitWalletInTx. */
export async function creditWalletInTx(
  tx: Prisma.TransactionClient,
  opts: { walletId: string; amount: number; type: LedgerType; reference: string; note?: string },
): Promise<{ balanceAfter: number; ledgerId: string }> {
  if (opts.amount <= 0) throw new WalletError("INVALID_AMOUNT", "Credit amount must be positive");
  const existing = await tx.walletLedger.findUnique({ where: { reference: opts.reference } });
  if (existing) throw new WalletError("DUPLICATE_REFERENCE", `Ledger reference ${opts.reference} already exists`);
  const updated = await tx.wallet.update({
    where: { id: opts.walletId },
    data: { balance: { increment: opts.amount }, totalFunded: opts.type === "FUNDING" || opts.type === "AGENT_FUNDING" ? { increment: opts.amount } : undefined },
  });
  const ledger = await tx.walletLedger.create({
    data: {
      walletId: opts.walletId, direction: "CREDIT", amount: opts.amount, balanceAfter: updated.balance,
      type: opts.type, reference: opts.reference, note: opts.note ?? null,
    },
  });
  return { balanceAfter: updated.balance, ledgerId: ledger.id };
}

/** FR-WAL-012/FR-WAL-013: adjustments require permission (checked by caller) and audit. */
export async function adjustWallet(opts: {
  walletId: string;
  amount: number; // signed: positive credit, negative debit
  note: string;
  actor: SessionUser;
  /** Deterministic ledger reference for idempotent retries (adversarial sweep). */
  reference?: string;
}): Promise<{ balanceAfter: number }> {
  const correlation = newCorrelationId("adj");
  if (opts.amount >= 0) {
    const r = await creditWallet({
      walletId: opts.walletId, amount: opts.amount, type: "ADJUSTMENT",
      reference: opts.reference ?? ledRef(opts.walletId), note: opts.note, actor: opts.actor, correlationId: correlation,
    });
    return { balanceAfter: r.balanceAfter };
  }
  const r = await debitWallet({
    walletId: opts.walletId, amount: Math.abs(opts.amount), type: "ADJUSTMENT",
    reference: opts.reference ?? ledRef(opts.walletId), note: opts.note, actor: opts.actor, correlationId: correlation,
  });
  return { balanceAfter: r.balanceAfter };
}

let ledSeq = Date.now() % 100000;
/** Default reference for ledger writes the caller did not name (ADJUSTMENT
 *  fallback + external invoice settlement). A random suffix keeps two
 *  processes (server + suite/seed run started inside the same 100 s window)
 *  from emitting identical WLT- references onto WalletLedger.reference's
 *  unique constraint — FR-WAL-005's duplicate wall then only sees genuinely
 *  duplicated EXPLICIT references, which is exactly what it exists for. */
export function ledRef(walletId: string): string {
  ledSeq = (ledSeq + 1) % 1_000_000_000;
  return `WLT-${walletId.slice(-6).toUpperCase()}-${ledSeq.toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

/** Notify a customer account — in-app inbox (dedup by key, FR-NTF-006) plus optional SMS/EMAIL dispatch. */
export async function notifyAccount(opts: {
  customerAccountId: string; title: string; body: string; template?: string;
  relatedType?: string; relatedId?: string; dedupeKey?: string;
  channels?: ("IN_APP" | "SMS" | "EMAIL" | "PUSH")[];
}): Promise<void> {
  const { sendNotification } = await import("@/lib/notifications");
  await sendNotification({
    audienceType: "CUSTOMER", customerAccountId: opts.customerAccountId,
    title: opts.title, body: opts.body, template: opts.template,
    channels: opts.channels ?? ["IN_APP"],
    dedupeKey: opts.dedupeKey, relatedType: opts.relatedType, relatedId: opts.relatedId,
  });
}
