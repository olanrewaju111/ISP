export interface VoucherLedgerEventForNasRepair {
  id: string;
  type: string;
  createdAt: Date;
}

export interface VoucherLifecycleDatesForNasRepair {
  createdAt: Date;
  soldAt: Date | null;
  redeemedAt: Date | null;
}

/**
 * Automatic NAS repair is allowed only when the persisted voucher lifecycle
 * and its immutable transaction ledger tell one unambiguous story.
 * Voucher fields are written by the app clock while ledger timestamps use the
 * database clock, so allow a small bounded clock skew.
 */
export function hasUnambiguousVoucherLedgerForNasRepair(
  history: VoucherLedgerEventForNasRepair[],
  voucher: VoucherLifecycleDatesForNasRepair,
  toleranceMs = 60_000,
): boolean {
  if (!voucher.soldAt || !voucher.redeemedAt || !Number.isFinite(toleranceMs) || toleranceMs < 0) return false;
  const sales = history.filter((event) => event.type === "SOLD_TO_CUSTOMER");
  const redemptions = history.filter((event) => event.type === "REDEEMED");
  if (sales.length !== 1 || redemptions.length !== 1) return false;

  const sold = sales[0];
  const redeemed = redemptions[0];
  const timestamps = [voucher.createdAt, voucher.soldAt, voucher.redeemedAt, sold.createdAt, redeemed.createdAt];
  if (timestamps.some((timestamp) => !(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime()))) return false;
  const terminalEvents = history.some((event) =>
    event.type === "RETURNED" || event.type === "REVOKED" || event.type === "EXPIRED"
  );
  if (terminalEvents ||
      sold.createdAt > redeemed.createdAt ||
      sold.createdAt.getTime() > voucher.soldAt.getTime() + toleranceMs ||
      redeemed.createdAt.getTime() < voucher.soldAt.getTime() - toleranceMs ||
      redeemed.createdAt.getTime() < voucher.createdAt.getTime() - toleranceMs ||
      voucher.redeemedAt.getTime() < voucher.soldAt.getTime() - toleranceMs ||
      redeemed.createdAt.getTime() > voucher.redeemedAt.getTime() + toleranceMs) return false;

  return true;
}
