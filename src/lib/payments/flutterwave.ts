// Flutterwave adapter — real integration (FR-PAY-001/002/003/006/007).
//
// Credentials are read from environment variables ONLY (never hardcoded, never logged):
//   FLUTTERWAVE_SECRET_KEY   — Secret key from Dashboard > Settings > API ("FLWSECK-...")
//   FLUTTERWAVE_SECRET_HASH  — secret hash sent by Flutterwave as the "verif-hash" webhook header
//   FLUTTERWAVE_BASE_URL     — default https://api.flutterwave.com (set to the sandbox URL only in lab)
//
// Standard checkout flow:
//   1. initiate()  POST /v3/payments        -> { link } hosted checkout page
//   2. customer pays on Flutterwave
//   3. webhook    "charge.completed"        -> verifyWebhook() checks the verif-hash header
//   4. settle      GET  /v3/transactions/verify_by_reference (server-to-server, FR-PAY-003)
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { logEvent } from "@/lib/observability";
import type {
  InitiateContext,
  PaymentProviderAdapter,
  ProviderInitiation,
  ProviderMode,
  ProviderCallContext,
  RefundResult,
  VerificationResult,
  WebhookVerdict,
} from "./types";
import { resolvePlatformReturnUrl } from "@/lib/payment-return-url";

const FALLBACK_BASE = "https://api.flutterwave.com";

function secretKey(): string {
  return (process.env.FLUTTERWAVE_SECRET_KEY ?? "").trim();
}

function secretHash(): string {
  return (process.env.FLUTTERWAVE_SECRET_HASH ?? "").trim();
}

function baseUrl(): string {
  return (process.env.FLUTTERWAVE_BASE_URL ?? FALLBACK_BASE).trim() || FALLBACK_BASE;
}

function publicBase(): string {
  return (process.env.HFX_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
}

/** Flutterwave test secret keys carry the "-X" suffix; treat everything else as live. */
function modeFor(key: string): ProviderMode {
  return key.endsWith("-X") ? "TEST" : "LIVE";
}

async function flwFetch(path: string, init?: RequestInit, context: ProviderCallContext = {}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const callId = randomUUID();
  const started = Date.now();
  const method = init?.method ?? "GET";
  const endpoint = path.split("?")[0];
  logEvent("debug", "provider", "flutterwave.request_started", { callId, correlationId: context.correlationId, operation: context.operation, method, endpoint });
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${secretKey()}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    logEvent("error", "provider", "flutterwave.request_failed", {
      callId, correlationId: context.correlationId, operation: context.operation, method, endpoint, durationMs: Date.now() - started,
      errorName: error instanceof Error ? error.name : "unknown",
    });
    throw error;
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = { status: "error", message: `Unparseable provider response (HTTP ${res.status})` };
  }
  logEvent(res.ok ? "info" : "warn", "provider", "flutterwave.response_received", {
    callId, correlationId: context.correlationId, operation: context.operation, method, endpoint, httpStatus: res.status, durationMs: Date.now() - started,
  });
  return { ok: res.ok, status: res.status, body };
}

class FlutterwaveAdapter implements PaymentProviderAdapter {
  readonly code = "FLUTTERWAVE";
  readonly label = "Flutterwave";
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
        : "Paste FLUTTERWAVE_SECRET_KEY (and FLUTTERWAVE_SECRET_HASH) into .env, then restart — key is read from the environment only",
    };
  }

  /** FR-PAY-001: start a hosted Standard checkout and hand back the payment link. */
  async initiate(ctx: InitiateContext): Promise<ProviderInitiation> {
    if (!this.isConfigured()) {
      const e = new Error("Flutterwave secret key is not configured (set FLUTTERWAVE_SECRET_KEY in .env)") as Error & { code?: string };
      e.code = "PROVIDER_NOT_CONFIGURED";
      throw e;
    }
    const redirectUrl = resolvePlatformReturnUrl(ctx.redirectUrl, publicBase());
    if (!redirectUrl) {
      const e = new Error("A valid HTTPS HFX_PUBLIC_BASE_URL is required; payment returns must stay on the platform origin") as Error & { code?: string };
      e.code = "RETURN_URL_NOT_CONFIGURED";
      throw e;
    }
    const payload = {
      tx_ref: ctx.reference,
      amount: ctx.amount / 100, // Flutterwave NGN amounts are in naira
      currency: ctx.currency,
      redirect_url: redirectUrl,
      payment_options: "card,banktransfer,ussd",
      customer: {
        name: ctx.customer.name,
        email: ctx.customer.email || `${ctx.reference.toLowerCase()}@payments.heedfx.invalid`,
        phonenumber: ctx.customer.phone || undefined,
      },
      customizations: {
        title: "myWorldConnect",
        description: ctx.purpose === "WALLET_FUNDING" ? "Wallet funding" : ctx.purpose,
      },
      meta: { reference: ctx.reference, purpose: ctx.purpose },
    };
    const res = await flwFetch("/v3/payments", { method: "POST", body: JSON.stringify(payload) }, { correlationId: ctx.correlationId, operation: "initiation" });
    if (!res.ok || res.body.status !== "success") {
      const e = new Error(
        `Flutterwave checkout rejected: ${String((res.body.message as string) ?? `HTTP ${res.status}`)}`
      ) as Error & { code?: string };
      e.code = [400, 401, 403, 404, 422].includes(res.status) ? "PROVIDER_REJECTED" : "PROVIDER_ERROR";
      throw e;
    }
    const data = (res.body.data ?? {}) as { link?: string };
    if (!data.link) {
      const e = new Error("Flutterwave returned no checkout link") as Error & { code?: string };
      e.code = "PROVIDER_MALFORMED";
      throw e;
    }
    return {
      providerRef: ctx.reference, // tx_ref is our reference; FLW transaction id arrives with the webhook
      checkoutUrl: data.link,
      mode: modeFor(secretKey()),
      raw: { txRef: ctx.reference, link: data.link, requestedAmount: payload.amount },
    };
  }

  /**
   * FR-PAY-002: validate the provider notification before trusting it.
   * Flutterwave signs webhooks by sending our secret hash back in the "verif-hash" header.
   */
  verifyWebhook(headers: Record<string, string>, rawBody: string): WebhookVerdict {
    const expected = secretHash();
    if (!expected) return { valid: false, reason: "FLUTTERWAVE_SECRET_HASH not configured — webhooks are rejected" };
    const received = headers["verif-hash"] ?? headers["Verif-Hash"] ?? "";
    if (!received) return { valid: false, reason: "Missing verif-hash header" };
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { valid: false, reason: "verif-hash signature mismatch" };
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

  /**
   * FR-PAY-003: never trust client success messages — confirm the transaction
   * server-to-server against Flutterwave before any money moves.
   */
  async verifyTransaction(reference: string, context: ProviderCallContext = {}): Promise<VerificationResult> {
    if (!this.isConfigured()) {
      return { verified: false, status: "UNCONFIGURED", reason: "Flutterwave secret key not configured" };
    }
    const res = await flwFetch(`/v3/transactions/verify_by_reference?reference=${encodeURIComponent(reference)}`, { method: "GET" }, { ...context, operation: context.operation ?? "verification" });
    if (res.status === 404 || (res.body.status === "error" && /no transaction/i.test(String(res.body.message ?? "")))) {
      return { verified: false, status: "NOT_FOUND", reason: "Provider has no transaction for this reference (yet)" };
    }
    if (!res.ok || res.body.status !== "success") {
      return { verified: false, status: "ERROR", reason: String(res.body.message ?? `HTTP ${res.status}`) };
    }
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    if (typeof data.tx_ref !== "string" || data.tx_ref !== reference) {
      return { verified: false, status: "REFERENCE_MISMATCH", reason: "Flutterwave returned a different or missing merchant reference" };
    }
    // FR-PAY-007: reconcile against the CAPTURED amount (amount_charged), not the
    // requested amount — a partial/under capture with status "successful" must not
    // credit the full initiated amount (adversarial sweep finding).
    const amountNaira = Number(data.amount_charged ?? data.amount ?? 0);
    const currency = String(data.currency ?? "");
    const txStatus = String(data.status ?? "");
    const txId = String(data.id ?? "");
    const ok = txStatus === "successful" && currency === "NGN" && amountNaira > 0;
    return {
      verified: ok,
      status: txStatus || "UNKNOWN",
      amount: Math.round(amountNaira * 100),
      currency,
      providerRef: txId || reference,
      reason: ok ? undefined : `Provider status "${txStatus}" / currency "${currency}" not payable`,
      raw: {
        id: data.id || null,
        txRef: data.tx_ref ?? reference,
        amount: data.amount ?? null,
        amountCharged: data.amount_charged ?? null,
        currency,
        status: txStatus,
      },
    };
  }

  /** Submit a provider refund. A successful HTTP response is only SUBMITTED, never CONFIRMED. */
  async refundTransaction(reference: string, amountKobo?: number, context: ProviderCallContext = {}): Promise<RefundResult> {
    if (!this.isConfigured()) {
      return { status: "REJECTED", reason: "Flutterwave secret key not configured" };
    }
    const txId = /^\d+$/.test(reference) ? reference : null;
    if (!txId) {
      return { status: "REJECTED", reason: "Flutterwave refund requires the numeric captured transaction id" };
    }
    // Network errors/timeouts are deliberately thrown: the caller records UNKNOWN
    // and keeps the amount reserved because the provider may have accepted it.
    const res = await flwFetch(`/v3/transactions/${txId}/refund`, {
      method: "POST",
      body: JSON.stringify(amountKobo !== undefined ? { amount: amountKobo / 100 } : {}),
    }, { ...context, operation: context.operation ?? "refund" });
    const detail = `Flutterwave refund request returned HTTP ${res.status}`;
    if (res.status >= 500) return { status: "UNKNOWN", reason: detail };
    if (!res.ok || res.body.status !== "success") return { status: "REJECTED", reason: detail };
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    return { status: "SUBMITTED", providerRef: String(data.id ?? txId) };
  }
}

export const flutterwaveAdapter = new FlutterwaveAdapter();

// Re-exported for lab tooling so the shared secret never needs to appear in shell history.
export function newProviderRef(prefix: string): string {
  return `${prefix.toLowerCase()}-${randomBytes(6).toString("hex")}`;
}
