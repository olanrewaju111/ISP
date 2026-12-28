import { createHash } from "node:crypto";

const IDEMPOTENCY_KEY_MIN = 16;
const IDEMPOTENCY_KEY_MAX = 128;

/**
 * Derive a stable, account-scoped database key from a client-generated request
 * key. Never put raw client keys into payment rows or logs.
 */
export function mobileFundingIdempotencyKey(accountId: string, rawKey: unknown): string {
  if (
    typeof rawKey !== "string" ||
    rawKey.length < IDEMPOTENCY_KEY_MIN ||
    rawKey.length > IDEMPOTENCY_KEY_MAX ||
    rawKey.trim() !== rawKey ||
    !/^[A-Za-z0-9._~-]+$/.test(rawKey)
  ) {
    throw Object.assign(new Error("A valid idempotencyKey is required"), {
      code: "IDEMPOTENCY_KEY_REQUIRED",
      status: 400,
    });
  }
  const digest = createHash("sha256").update(rawKey).digest("hex");
  return `mobile:${accountId}:${digest}`;
}

export function matchesMobileFundingIntent(
  payment: {
    customerAccountId: string;
    walletId: string | null;
    amount: number;
    provider: string;
    purpose: string;
    currency: string;
  },
  expected: {
    accountId: string;
    walletId: string;
    amount: number;
    provider: string;
  },
): boolean {
  return payment.customerAccountId === expected.accountId &&
    payment.walletId === expected.walletId &&
    payment.amount === expected.amount &&
    payment.provider === expected.provider &&
    payment.purpose === "WALLET_FUNDING" &&
    payment.currency === "NGN";
}
