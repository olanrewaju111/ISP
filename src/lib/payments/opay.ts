// OPay adapter — real integration (FR-PAY-001/002/003/007), app-to-app rail for
// the mobile customer app: the customer taps "Pay with OPay", the hosted OPay
// cashier opens in the phone browser and hands the session to the installed
// OPay app for authorization (cashier-create `evokeOpay`), then the verified
// callback/settlement path credits the wallet exactly like every other rail.
//
// Credentials are read from environment variables ONLY (never hardcoded, never logged):
//   OPAY_MERCHANT_ID    — Merchant Id from the OPay merchant dashboard ("MerchantId" header)
//   OPAY_PUBLIC_KEY     — public key ("OPAYPUB...") — bearer auth for cashier/create
//   OPAY_PRIVATE_KEY    — private/secret key ("OPAYPRV...") — HMAC-SHA512 request signing
//                         (status query) AND callback signature verification
//   OPAY_BASE_URL       — default https://liveapi.opaycheckout.com/api/v1/international
//                         (sandbox: https://testapi.opaycheckout.com/api/v1/international)
//   OPAY_COUNTRY        — default "NG"
//   OPAY_PAY_METHOD     — cashier payMethod filter, default "OPay" (the wallet/app rail);
//                         set to ALL to let the cashier offer every method
//   OPAY_EVOKE_APP      — default on ("1"); "0" keeps the cashier purely on the web flow
//   HFX_PUBLIC_BASE_URL — absolute platform origin, needed because OPay requires an
//                         absolute returnUrl/callbackUrl (relative mobile paths are not URLs)
//
// Wire contract (OPay Checkout / Cashier API, documentation.opaycheckout.com):
//   1. initiate()  POST /cashier/create  -> { data: { cashierUrl, orderNo } }
//      auth: `Authorization: Bearer <PUBLIC_KEY>` + `MerchantId`
//   2. customer authorizes in the OPay app (or on the cashier web page)
//   3. webhook     callback notification -> verifyWebhook() checks the HMAC-SHA512
//      signature (headers x-opay-encrypted-body / x-opay-signature / sign, or a
//      `sign` field in the body) — signatures are computed over the raw body or
//      the key-sorted JSON form with OPAY_PRIVATE_KEY
//   4. settle      POST /cashier/status (server-to-server, FR-PAY-003) — the
//      bearer token is HMAC-SHA512(sorted JSON body, PRIVATE_KEY) + `MerchantId`.
//      Statuses: SUCCESS | PENDING | FAIL | CLOSE | CANCEL (amounts in kobo).
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { logEvent } from "@/lib/observability";
import type {
  InitiateContext,
  PaymentProviderAdapter,
  ProviderInitiation,
  ProviderMode,
  ProviderCallContext,
  VerificationResult,
  WebhookVerdict,
} from "./types";
import { resolvePlatformReturnUrl } from "@/lib/payment-return-url";

const FALLBACK_BASE = "https://liveapi.opaycheckout.com/api/v1/international";

function merchantId(): string {
  return (process.env.OPAY_MERCHANT_ID ?? "").trim();
}
function publicKey(): string {
  return (process.env.OPAY_PUBLIC_KEY ?? "").trim();
}
function privateKey(): string {
  return (process.env.OPAY_PRIVATE_KEY ?? "").trim();
}
function baseUrl(): string {
  return (process.env.OPAY_BASE_URL ?? FALLBACK_BASE).trim() || FALLBACK_BASE;
}
function country(): string {
  return (process.env.OPAY_COUNTRY ?? "NG").trim() || "NG";
}
function payMethod(): string {
  return (process.env.OPAY_PAY_METHOD ?? "OPay").trim();
}
function evokeApp(): boolean {
  return (process.env.OPAY_EVOKE_APP ?? "1").trim() !== "0";
}
/** Absolute platform origin for returnUrl/callbackUrl (never log it — it is not secret, but keep the surface tight). */
function publicBase(): string {
  return (process.env.HFX_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
}

/** Sandbox base URLs carry "testapi"; everything else is treated as live. */
function modeFor(base: string): ProviderMode {
  return /testapi\./i.test(base) ? "TEST" : "LIVE";
}

/**
 * OPay signs the JSON payload with HMAC-SHA512 after sorting the request keys
 * alphabetically (their PHP sample: `hash_hmac('sha512', sortedJson, privateKey)`;
 * Java sample: TreeMap + Gson). We therefore serialize ONCE in key-sorted form,
 * sign that exact string, and send that exact string as the body — the wire
 * bytes and the signed bytes can never drift apart.
 */
export function sortedJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${sortedJson((value as Record<string, unknown>)[k])}`);
  return `{${parts.join(",")}}`;
}

export function opayHmac(payload: string, key: string): string {
  return createHmac("sha512", key).update(payload).digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!/^[a-f0-9]{128}$/i.test(a) || !/^[a-f0-9]{128}$/i.test(b)) {
    return false;
  }

  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");

  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * OPay v1 callback authentication string.
 * This is separate from HMAC-SHA512 API request signing.
 */
function isPositiveIntegerString(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 15) return false;
  if (value.charCodeAt(0) === 48) return false;
  if (!Number.isSafeInteger(Number(value))) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function isNonEmptyCallbackString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value;
}

function validateOpayCallbackPayload(payload: Record<string, unknown>): string | null {
  const required = [
    "amount", "currency", "reference", "refunded",
    "status", "timestamp", "token", "transactionId",
  ];

  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) {
      return `OPay callback missing ${key}`;
    }
  }

  if (!isPositiveIntegerString(payload.amount)) return "Invalid OPay callback amount";
  if (payload.currency !== "NGN") return "Invalid OPay callback currency";
  if (!isNonEmptyCallbackString(payload.reference, 128)) return "Invalid OPay callback reference";
  if (!isNonEmptyCallbackString(payload.status, 32)) return "Invalid OPay callback status";
  if (!isNonEmptyCallbackString(payload.timestamp, 128)) return "Invalid OPay callback timestamp";
  if (!isNonEmptyCallbackString(payload.transactionId, 128)) return "Invalid OPay callback transactionId";

  if (typeof payload.refunded !== "boolean") {
    return "Invalid OPay callback refunded flag";
  }

  if (
    payload.token !== null &&
    payload.token !== "" &&
    !isNonEmptyCallbackString(payload.token, 2048)
  ) {
    return "Invalid OPay callback token";
  }

  return null;
}

export function opayCallbackSigningString(
  payload: Record<string, unknown>,
): string {
  const validationError = validateOpayCallbackPayload(payload);
  if (validationError) throw new Error(validationError);

  const fields = [
    `Amount:${JSON.stringify(payload.amount)}`,
    `Currency:${JSON.stringify(payload.currency)}`,
    `Reference:${JSON.stringify(payload.reference)}`,
    `Refunded:${payload.refunded ? "t" : "f"}`,
    `Status:${JSON.stringify(payload.status)}`,
    `Timestamp:${JSON.stringify(payload.timestamp)}`,
    `Token:${JSON.stringify(payload.token === null ? "" : payload.token)}`,
    `TransactionID:${JSON.stringify(payload.transactionId)}`,
  ];

  return `{${fields.join(",")}}`;
}

export function opayCallbackHmac(
  payload: Record<string, unknown>,
  key: string,
): string {
  return createHmac("sha3-512", key)
    .update(opayCallbackSigningString(payload))
    .digest("hex");
}

/**
 * Absolute returnUrl for the cashier. OPay requires an absolute URL; relative
 * mobile paths ("/") are only usable when the platform origin is configured.
 */
export function resolveReturnUrl(redirectUrl: string | undefined, base: string): string | null {
  if (!base) return null;
  return resolvePlatformReturnUrl(redirectUrl, base);
}

/** The cashier payload — exported pure so unit tests can assert the wire shape. */
export function buildCreatePayload(ctx: {
  reference: string;
  amount: number; // kobo
  currency: string;
  purpose: string;
  customer: { name: string; email?: string | null; phone?: string | null };
  returnUrl: string;
  callbackUrl?: string;
}): Record<string, unknown> {
  const method = payMethod().toUpperCase();
  const payload: Record<string, unknown> = {
    amount: { currency: ctx.currency, total: Math.round(ctx.amount) }, // integer kobo
    country: country(),
    reference: ctx.reference,
    returnUrl: ctx.returnUrl,
    product: {
      name: ctx.purpose === "WALLET_FUNDING" ? "myWorldConnect wallet funding" : `myWorldConnect ${ctx.purpose}`,
      description: ctx.purpose === "WALLET_FUNDING" ? "Wallet funding" : ctx.purpose,
    },
  };
  if (method && method !== "ALL") payload.payMethod = payMethod();
  if (evokeApp()) payload.evokeOpay = true;
  if (ctx.callbackUrl) payload.callbackUrl = ctx.callbackUrl;
  const info: Record<string, string> = {};
  if (ctx.customer.name) info.userName = ctx.customer.name;
  if (ctx.customer.email) info.userEmail = ctx.customer.email;
  if (ctx.customer.phone) info.userPhone = ctx.customer.phone;
  if (Object.keys(info).length > 0) payload.userInfo = info;
  return payload;
}

/** Map OPay status only when the successful response has complete evidence. */
export function mapOpayStatus(
  status: string,
  amountTotalKobo?: number,
  currency?: string,
  orderNo?: string,
): VerificationResult {
  const s = String(status ?? "").toUpperCase();
  const base = { amount: amountTotalKobo, currency, providerRef: orderNo };

  if (s === "SUCCESS") {
    const validAmount =
      typeof amountTotalKobo === "number" &&
      Number.isSafeInteger(amountTotalKobo) &&
      amountTotalKobo > 0;
    const validOrderNo = typeof orderNo === "string" && orderNo.trim().length > 0;
    const ok = validAmount && currency === "NGN" && validOrderNo;

    return {
      verified: ok,
      status: s,
      ...base,
      reason: ok ? undefined : "OPay SUCCESS response is missing a valid amount, NGN currency or order number",
    };
  }

  if (["PENDING", "INITIAL"].includes(s)) {
    return { verified: false, status: "PENDING", ...base, reason: "OPay has not confirmed this payment yet" };
  }

  if (["FAIL", "CLOSE", "CANCEL", "FAILED"].includes(s)) {
    return { verified: false, status: s, ...base, reason: `OPay reported "${s}"` };
  }

  return {
    verified: false,
    status: s || "UNKNOWN",
    ...base,
    reason: `Unknown OPay status "${status}"`,
  };
}

async function opayFetch(path: string, bodyJson: string, bearer: string, context: ProviderCallContext = {}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const callId = randomUUID();
  const started = Date.now();
  const endpoint = path.split("?")[0];
  logEvent("debug", "provider", "opay.request_started", { callId, correlationId: context.correlationId, operation: context.operation, method: "POST", endpoint });
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        MerchantId: merchantId(),
        "Content-Type": "application/json",
      },
      body: bodyJson,
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    logEvent("error", "provider", "opay.request_failed", {
      callId, correlationId: context.correlationId, operation: context.operation, method: "POST", endpoint, durationMs: Date.now() - started,
      errorName: error instanceof Error ? error.name : "unknown",
    });
    throw error;
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = { code: "PARSE", message: `Unparseable provider response (HTTP ${res.status})` };
  }
  logEvent(res.ok ? "info" : "warn", "provider", "opay.response_received", {
    callId, correlationId: context.correlationId, operation: context.operation, method: "POST", endpoint, httpStatus: res.status, durationMs: Date.now() - started,
  });
  return { ok: res.ok, status: res.status, body };
}

// OPay v1 callback signatures are carried in the JSON sha512 property.

class OpayAdapter implements PaymentProviderAdapter {
  readonly code = "OPAY";
  readonly label = "OPay";
  readonly real = true;

  isConfigured(): boolean {
    return merchantId().length > 0 && publicKey().length > 0 && privateKey().length > 0;
  }

  configSummary() {
    const configured = this.isConfigured();
    return {
      code: this.code,
      label: this.label,
      real: this.real,
      mode: configured ? modeFor(baseUrl()) : ("SIMULATED" as ProviderMode),
      configured,
      hint: configured
        ? undefined
        : "Paste OPAY_MERCHANT_ID, OPAY_PUBLIC_KEY and OPAY_PRIVATE_KEY into .env (plus HFX_PUBLIC_BASE_URL for the app handoff), then restart — keys are read from the environment only",
    };
  }

  /** FR-PAY-001: create a hosted OPay cashier order and hand back the cashier URL. */
  async initiate(ctx: InitiateContext): Promise<ProviderInitiation> {
    if (!this.isConfigured()) {
      const e = new Error("OPay is not configured (set OPAY_MERCHANT_ID, OPAY_PUBLIC_KEY, OPAY_PRIVATE_KEY in .env)") as Error & { code?: string };
      e.code = "PROVIDER_NOT_CONFIGURED";
      throw e;
    }
    const returnUrl = resolveReturnUrl(ctx.redirectUrl, publicBase());
    if (!returnUrl) {
      const e = new Error(
        "OPay requires an absolute returnUrl — set HFX_PUBLIC_BASE_URL in .env (or pass an absolute redirectUrl)",
      ) as Error & { code?: string };
      e.code = "PROVIDER_NOT_CONFIGURED";
      throw e;
    }
    const base = publicBase();
    const payload = buildCreatePayload({
      reference: ctx.reference,
      amount: ctx.amount,
      currency: ctx.currency,
      purpose: ctx.purpose,
      customer: ctx.customer,
      returnUrl,
      callbackUrl: base ? `${base}/api/payments/opay/webhook` : undefined,
    });
    // cashier/create auth = the PUBLIC key as bearer (per the OPay Cashier API).
    const res = await opayFetch("/cashier/create", sortedJson(payload), publicKey(), { correlationId: ctx.correlationId, operation: "initiation" });
    if (!res.ok || res.body.code !== "00000") {
      const e = new Error(
        `OPay cashier rejected the order: ${String((res.body.message as string) ?? res.body.reason ?? `HTTP ${res.status}`)}`,
      ) as Error & { code?: string };
      e.code = [400, 401, 403, 404, 422].includes(res.status) ? "PROVIDER_REJECTED" : "PROVIDER_ERROR";
      throw e;
    }
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    const cashierUrl = typeof data.cashierUrl === "string" ? data.cashierUrl : "";
    const orderNo = typeof data.orderNo === "string" ? data.orderNo.trim() : "";

    let validCashierUrl = false;
    try {
      validCashierUrl = new URL(cashierUrl).protocol === "https:";
    } catch {
      validCashierUrl = false;
    }

    if (!validCashierUrl || !orderNo) {
      const e = new Error("OPay returned an invalid cashierUrl or missing orderNo") as Error & { code?: string };
      e.code = "PROVIDER_MALFORMED";
      throw e;
    }

    return {
      providerRef: orderNo,
      checkoutUrl: cashierUrl,
      mode: modeFor(baseUrl()),
      raw: { reference: ctx.reference, orderNo: data.orderNo ?? null, cashierUrl, evokeOpay: evokeApp() },
    };
  }

  /**
   * FR-PAY-002: validate OPay v1 callback notifications using the JSON sha512
   * field and HMAC-SHA3-512 over the documented canonical payload.
   */
  verifyWebhook(
    _headers: Record<string, string>,
    rawBody: string,
  ): WebhookVerdict {
    const key = privateKey();

    if (!key) {
      return {
        valid: false,
        reason: "OPAY_PRIVATE_KEY not configured — OPay callbacks are rejected",
      };
    }

    let parsed: Record<string, unknown>;

    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return { valid: false, reason: "OPay callback body is not valid JSON" };
    }

    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.type !== "transaction-status"
    ) {
      return { valid: false, reason: "Unsupported OPay callback event" };
    }

    const payload = parsed.payload;

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { valid: false, reason: "OPay callback payload missing or invalid" };
    }

    const data = payload as Record<string, unknown>;
    const signature = typeof parsed.sha512 === "string" ? parsed.sha512 : "";

    if (!/^[a-f0-9]{128}$/i.test(signature)) {
      return { valid: false, reason: "Invalid or missing OPay SHA3-512 signature" };
    }

    try {
      const expected = opayCallbackHmac(data, key);

      if (!timingSafeHexEqual(expected, signature)) {
        return { valid: false, reason: "OPay callback signature mismatch" };
      }
    } catch (error) {
      return {
        valid: false,
        reason: error instanceof Error ? error.message : "Invalid OPay callback",
      };
    }

    const validationError = validateOpayCallbackPayload(data);
    if (validationError) return { valid: false, reason: validationError };

    return {
      valid: true,
      event: "transaction-status",
      data,
    };
  }

  /**
   * FR-PAY-003: never trust the callback alone — confirm with OPay
   * server-to-server. Status auth = HMAC-SHA512(sorted body, PRIVATE_KEY) as
   * the bearer token plus the MerchantId header.
   */
  async verifyTransaction(reference: string, context: ProviderCallContext = {}): Promise<VerificationResult> {
    if (!this.isConfigured()) {
      return { verified: false, status: "UNCONFIGURED", reason: "OPay keys not configured" };
    }

    if (typeof reference !== "string" || !reference.trim()) {
      return { verified: false, status: "INVALID_REFERENCE", reason: "Payment reference is required" };
    }

    const requestedReference = reference.trim();
    const body = { country: country(), reference: requestedReference };
    const res = await opayFetch(
      "/cashier/status",
      sortedJson(body),
      opayHmac(sortedJson(body), privateKey()),
      { ...context, operation: context.operation ?? "verification" },
    );

    if (!res.ok || res.body.code !== "00000") {
      return {
        verified: false,
        status: "ERROR",
        reason: String(res.body.message ?? `HTTP ${res.status}`),
        raw: res.body,
      };
    }

    const data = res.body.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { verified: false, status: "MALFORMED", reason: "OPay status response data is invalid", raw: res.body };
    }

    const record = data as Record<string, unknown>;
    if (record.reference !== requestedReference) {
      return {
        verified: false,
        status: "REFERENCE_MISMATCH",
        reason: "OPay returned a different payment reference",
        raw: res.body,
      };
    }

    const amountValue = record.amount;
    const amountRecord =
      amountValue && typeof amountValue === "object" && !Array.isArray(amountValue)
        ? amountValue as Record<string, unknown>
        : {};

    const amount = amountRecord.total;
    const currency = amountRecord.currency;
    const orderNo = typeof record.orderNo === "string" ? record.orderNo.trim() : "";

    if (
      typeof amount !== "number" ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      currency !== "NGN" ||
      !orderNo
    ) {
      return {
        verified: false,
        status: typeof record.status === "string" ? record.status.toUpperCase() : "MALFORMED",
        reason: "OPay status response has invalid amount, currency or order number",
        raw: res.body,
      };
    }

    return {
      ...mapOpayStatus(
        typeof record.status === "string" ? record.status : "",
        amount,
        currency,
        orderNo,
      ),
      raw: res.body,
    };
  }

  // NOTE: OPay refunds run from the merchant dashboard (their refund API is
  // merchant-support gated), so this adapter deliberately does NOT implement
  // refundTransaction — the settle/refund rails already degrade honestly to
  // "no provider refund rail available" and route reversals through the console.
}

export const opayAdapter = new OpayAdapter();

/** Lab helper — same shape as the Flutterwave one (never used in the money path). */
export function newOpayRef(prefix: string): string {
  return `${prefix.toLowerCase()}-${randomBytes(6).toString("hex")}`;
}
