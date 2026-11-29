// Paystack adapter — real integration (FR-PAY-001/002/003), same contract as Flutterwave.
//
// Credentials are read from environment variables ONLY:
//   PAYSTACK_SECRET_KEY — "sk_test_..." / "sk_live_..." from Dashboard > Settings > API Keys & Webhooks
//
// Flow:
//   1. initiate()          POST /transaction/initialize -> authorization_url hosted checkout
//   2. webhook             x-paystack-signature = HMAC-SHA512(rawBody, secretKey)
//   3. verifyTransaction   GET /transaction/verify/:reference (server-to-server, FR-PAY-003)
//   4. refundTransaction   POST /refund (when PAYSTACK supports it on the account)
// When PAYSTACK_SECRET_KEY is absent the registry falls back to the labelled
// simulation, so nothing about the checkout UX changes in the lab.
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  InitiateContext,
  PaymentProviderAdapter,
  ProviderInitiation,
  ProviderMode,
  RefundResult,
  VerificationResult,
  WebhookVerdict,
} from "./types";

const FALLBACK_BASE = "https://api.paystack.co";

function secretKey(): string {
  return (process.env.PAYSTACK_SECRET_KEY ?? "").trim();
}

function baseUrl(): string {
  return (process.env.PAYSTACK_BASE_URL ?? FALLBACK_BASE).trim() || FALLBACK_BASE;
}

function modeFor(key: string): ProviderMode {
  return key.startsWith("sk_test") || key.startsWith("pk_test") ? "TEST" : "LIVE";
}

async function paystackFetch(path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = { status: false, message: `Unparseable provider response (HTTP ${res.status})` };
  }
  return { ok: res.ok, status: res.status, body };
}

class PaystackAdapter implements PaymentProviderAdapter {
  readonly code = "PAYSTACK";
  readonly label = "Paystack";
  readonly real = true;

  isConfigured(): boolean {
    return secretKey().length > 0;
  }

  configSummary() {
    const key = secretKey();
    const configured = key.length > 0;
    return {
      code: this.code,
      label: this.label,
      real: this.real,
      mode: configured ? modeFor(key) : "SIMULATED" as ProviderMode,
      configured,
      hint: configured
        ? undefined
        : "Paste PAYSTACK_SECRET_KEY into .env, then restart — key is read from the environment only",
    };
  }

  async initiate(ctx: InitiateContext): Promise<ProviderInitiation> {
    if (!this.isConfigured()) {
      const e = new Error("Paystack secret key is not configured (set PAYSTACK_SECRET_KEY in .env)") as Error & { code?: string };
      e.code = "PROVIDER_NOT_CONFIGURED";
      throw e;
    }
    const res = await paystackFetch("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        reference: ctx.reference,
        amount: ctx.amount, // Paystack expects kobo already
        email: ctx.customer.email || `${ctx.reference.toLowerCase()}@payments.heedfx.invalid`,
        currency: ctx.currency,
        callback_url: ctx.redirectUrl ?? undefined,
        metadata: { purpose: ctx.purpose, customer_name: ctx.customer.name, phone: ctx.customer.phone ?? undefined },
      }),
    });
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (!res.ok || res.body.status !== true || !data.authorization_url) {
      const e = new Error(`Paystack checkout rejected: ${String(res.body.message ?? `HTTP ${res.status}`)}`) as Error & { code?: string };
      e.code = "PROVIDER_REJECTED";
      throw e;
    }
    return {
      providerRef: ctx.reference,
      checkoutUrl: String(data.authorization_url),
      mode: modeFor(secretKey()),
      raw: { reference: ctx.reference, authorizationUrl: data.authorization_url },
    };
  }

  /** FR-PAY-002: x-paystack-signature = HMAC-SHA512(rawBody, secretKey). */
  verifyWebhook(headers: Record<string, string>, rawBody: string): WebhookVerdict {
    const key = secretKey();
    if (!key) return { valid: false, reason: "PAYSTACK_SECRET_KEY not configured — webhooks are rejected" };
    const received = headers["x-paystack-signature"] ?? "";
    if (!received) return { valid: false, reason: "Missing x-paystack-signature header" };
    const expected = createHmac("sha512", key).update(rawBody).digest("hex");
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { valid: false, reason: "x-paystack-signature mismatch" };
    }
    let parsed: { event?: string; data?: Record<string, unknown> };
    try {
      parsed = JSON.parse(rawBody) as { event?: string; data?: Record<string, unknown> };
    } catch {
      return { valid: false, reason: "Webhook body is not valid JSON" };
    }
    if (!parsed.event) return { valid: false, reason: "Webhook body missing event" };
    return { valid: true, event: parsed.event, data: parsed.data ?? {} };
  }

  async verifyTransaction(reference: string): Promise<VerificationResult> {
    if (!this.isConfigured()) {
      return { verified: false, status: "UNCONFIGURED", reason: "Paystack secret key not configured" };
    }
    const res = await paystackFetch(`/transaction/verify/${encodeURIComponent(reference)}`, { method: "GET" });
    if (res.status === 404) {
      return { verified: false, status: "NOT_FOUND", reason: "Provider has no transaction for this reference (yet)" };
    }
    if (!res.ok || res.body.status !== true) {
      return { verified: false, status: "ERROR", reason: String(res.body.message ?? `HTTP ${res.status}`) };
    }
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    const amountKobo = Number(data.amount ?? 0);
    const currency = String(data.currency ?? "");
    const txStatus = String(data.status ?? "");
    const ok = txStatus === "success" && currency === "NGN" && amountKobo > 0;
    return {
      verified: ok,
      status: txStatus.toUpperCase() || "UNKNOWN",
      amount: amountKobo,
      currency,
      providerRef: String(data.id ?? reference),
      reason: ok ? undefined : `Provider status "${txStatus}" / currency "${currency}" not payable`,
      raw: { id: data.id ?? null, reference, amount: amountKobo, currency, status: txStatus },
    };
  }

  async refundTransaction(reference: string, amountKobo?: number): Promise<RefundResult> {
    if (!this.isConfigured()) {
      return { refunded: false, reason: "Paystack secret key not configured" };
    }
    const res = await paystackFetch("/refund", {
      method: "POST",
      body: JSON.stringify({ transaction: reference, ...(amountKobo ? { amount: amountKobo } : {}), currency: "NGN" }),
    });
    if (!res.ok || res.body.status !== true) {
      return { refunded: false, reason: String(res.body.message ?? `HTTP ${res.status}`) };
    }
    return { refunded: true, providerRef: String((res.body.data as Record<string, unknown> | undefined)?.id ?? "") };
  }
}

export const paystackAdapter = new PaystackAdapter();
