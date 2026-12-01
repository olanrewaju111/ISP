// Adapter factory + registry — the only place route code touches providers (FR-PAY-001).
// Real rails: Flutterwave (hosted checkout) and OPay (hosted cashier with the
// app-to-app handoff for the mobile customer app — the Paystack integration was
// removed 2026-11-30). BANK_TRANSFER / MOCK remain the labelled simulation rails.
import type { PaymentProviderAdapter } from "./types";
import { flutterwaveAdapter } from "./flutterwave";
import { opayAdapter } from "./opay";
import { bankTransferAdapter, mockAdapter } from "./simulated";

const adapters: Record<string, PaymentProviderAdapter> = {
  FLUTTERWAVE: flutterwaveAdapter,
  OPAY: opayAdapter,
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
