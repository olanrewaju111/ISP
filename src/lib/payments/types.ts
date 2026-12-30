// Payment provider adapter interface — FR-PAY-001/002/003/006, TAD §9 provider abstraction.
// Every real provider (Flutterwave — the platform's sole card processor) implements this contract;
// the platform only ever settles money through adapter.verified results (FR-PAY-003).

export type ProviderMode = "LIVE" | "TEST" | "SIMULATED";

export type InitiateContext = {
  reference: string; // our PAY-XXXXXX reference, sent as tx_ref
  amount: number; // kobo
  currency: string; // NGN
  purpose: string;
  customer: { name: string; email?: string | null; phone?: string | null };
  redirectUrl?: string; // where the provider browser flow returns to
  correlationId?: string;
};

export type ProviderInitiation = {
  providerRef: string;
  checkoutUrl?: string | null;
  mode: ProviderMode;
  raw?: unknown; // provider payload kept for reconciliation (FR-PAY-007)
};

export type WebhookVerdict = {
  valid: boolean;
  reason?: string;
  event?: string;
  data?: Record<string, unknown>;
};

export type VerificationResult = {
  verified: boolean;
  status: string;
  amount?: number; // kobo as reported by provider
  currency?: string;
  providerRef?: string;
  reason?: string;
  raw?: unknown;
};

export type ProviderCallContext = {
  correlationId?: string;
  operation?: "initiation" | "verification" | "refund";
};

export type RefundResult = {
  /** SUBMITTED means the provider accepted the request, not that money was returned. */
  status: "SUBMITTED" | "REJECTED" | "UNKNOWN";
  providerRef?: string;
  reason?: string;
};

export interface PaymentProviderAdapter {
  readonly code: string; // FLUTTERWAVE | BANK_TRANSFER | MOCK
  readonly label: string;
  readonly real: boolean; // true when the adapter talks to the provider API
  isConfigured(): boolean;
  /** Configuration status for the console — never exposes secret values. */
  configSummary(): { code: string; label: string; real: boolean; mode: ProviderMode; configured: boolean; hint?: string };
  initiate(ctx: InitiateContext): Promise<ProviderInitiation>;
  verifyWebhook(headers: Record<string, string>, rawBody: string): WebhookVerdict;
  verifyTransaction(reference: string, context?: ProviderCallContext): Promise<VerificationResult>;
  /** Optional refund rail. SUBMITTED is not proof of settlement; UNKNOWN must remain reserved for reconciliation. */
  refundTransaction?(reference: string, amountKobo?: number, context?: ProviderCallContext): Promise<RefundResult>;
}
