// Simulated provider adapter — console/demo path for providers whose real keys are not
// wired yet (FR-PAY-001 lists "approved payment providers"; simulation is explicit and
// labelled so a simulated confirmation can never be mistaken for a real one).
import { randomBytes } from "node:crypto";
import type {
  InitiateContext,
  PaymentProviderAdapter,
  ProviderInitiation,
  RefundResult,
  VerificationResult,
  WebhookVerdict,
} from "./types";

class SimulatedAdapter implements PaymentProviderAdapter {
  readonly real = false;
  constructor(readonly code: string, readonly label: string) {}

  isConfigured(): boolean {
    return true; // simulation is always "available", clearly marked SIMULATED
  }

  configSummary() {
    return {
      code: this.code,
      label: this.label,
      real: this.real,
      mode: "SIMULATED" as const,
      configured: true,
      hint: "Console-only simulation — no real provider call; confirmations are staff-initiated",
    };
  }

  async initiate(ctx: InitiateContext): Promise<ProviderInitiation> {
    return {
      providerRef: `${this.code.toLowerCase()}-${randomBytes(6).toString("hex")}`,
      checkoutUrl: null,
      mode: "SIMULATED",
      raw: { simulated: true, reference: ctx.reference },
    };
  }

  verifyWebhook(): WebhookVerdict {
    return { valid: false, reason: "Simulated provider does not send webhooks — use the console confirmation path" };
  }

  async verifyTransaction(): Promise<VerificationResult> {
    return { verified: false, status: "SIMULATED", reason: "No real provider to verify against" };
  }

  /** Simulated refund — records locally, no provider rail (FR-PAY-008 console path). */
  async refundTransaction(): Promise<RefundResult> {
    return { refunded: true, providerRef: `sim-refund-${randomBytes(4).toString("hex")}` };
  }
}

export const paystackSimAdapter = new SimulatedAdapter("PAYSTACK", "Paystack (simulated)");
export const bankTransferAdapter = new SimulatedAdapter("BANK_TRANSFER", "Bank transfer (manual)");
export const mockAdapter = new SimulatedAdapter("MOCK", "Mock provider");
