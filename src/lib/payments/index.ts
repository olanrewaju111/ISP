// Adapter factory + registry — the only place route code touches providers (FR-PAY-001).
import type { PaymentProviderAdapter } from "./types";
import { flutterwaveAdapter } from "./flutterwave";
import { paystackAdapter } from "./paystack";
import { bankTransferAdapter, mockAdapter, paystackSimAdapter } from "./simulated";

// Paystack uses the REAL adapter when credentials are configured, falling back to
// the labelled simulation otherwise — same pattern as Flutterwave's live/test modes.
const paystackEffective: PaymentProviderAdapter = paystackAdapter.isConfigured() ? paystackAdapter : paystackSimAdapter;

const adapters: Record<string, PaymentProviderAdapter> = {
  FLUTTERWAVE: flutterwaveAdapter,
  PAYSTACK: paystackEffective,
  BANK_TRANSFER: bankTransferAdapter,
  MOCK: mockAdapter,
};

export function getAdapter(providerCode: string): PaymentProviderAdapter {
  const adapter = adapters[providerCode];
  if (!adapter) {
    const e = new Error(`Unknown payment provider "${providerCode}"`) as Error & { code?: string };
    e.code = "PROVIDER_UNKNOWN";
    throw e;
  }
  return adapter;
}

export function listProviders() {
  return Object.values(adapters).map((a) => a.configSummary());
}

export type { PaymentProviderAdapter, ProviderInitiation, VerificationResult, RefundResult, WebhookVerdict, InitiateContext } from "./types";
export { settlePayment, type SettlementResult } from "./settle";
