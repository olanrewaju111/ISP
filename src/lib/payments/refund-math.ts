// Pure refund-reference math (sweep round 3). Lives outside the route file so
// unit tests can load it without the next/server runtime.
import { ApiError } from "@/lib/api";

/**
 * Sequence-derived refund ledger reference. The first refund of a payment
 * keeps the historical bare form `REF-<ref>`; later partials append the
 * sequence (`REF-<ref>-2`). The unique ledger row IS the refund claim.
 */
export function refundLedgerReference(paymentRef: string, seq: number): string {
  if (seq < 1 || !Number.isInteger(seq)) throw new ApiError("INTERNAL", "Refund sequence must be a positive integer", 500);
  return seq === 1 ? `REF-${paymentRef}` : `REF-${paymentRef}-${seq}`;
}

/** Highest existing refund sequence for a payment (`REF-<ref>` = 1). */
export function nextRefundSeq(paymentRef: string, references: string[]): number {
  let max = 0;
  for (const r of references) {
    if (!isRefRowFor(paymentRef, r)) continue;
    const tail = r.slice(`REF-${paymentRef}`.length);
    const n = tail === "" ? 1 : /^-(\d+)$/.exec(tail)?.[1];
    if (n) max = Math.max(max, Number(n));
    else max = Math.max(max, 1); // unknown suffix shape — assume occupied
  }
  return max + 1;
}

/**
 * Boundary-safe row test: `REF-PAY-0001234` is a DIFFERENT payment whose
 * reference merely prefix-matches PAY-000123 — its rows must never count
 * toward another payment's refund cap (the same class of bug the `#ref#`
 * guard solves for voucher-transaction notes). A row belongs to the payment
 * iff the remainder after `REF-<ref>` is empty or starts with `-`.
 */
export function isRefRowFor(paymentRef: string, ledgerRef: string): boolean {
  if (!ledgerRef.startsWith(`REF-${paymentRef}`)) return false;
  const tail = ledgerRef.slice(`REF-${paymentRef}`.length);
  return tail === "" || tail.startsWith("-");
}
