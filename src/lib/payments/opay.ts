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
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  InitiateContext,
  PaymentProviderAdapter,
  ProviderInitiation,
  ProviderMode,
  VerificationResult,
  WebhookVerdict,
} from "./types";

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
  const ba = Buffer.from(String(a).toLowerCase());
  const bb = Buffer.from(String(b).toLowerCase());
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Absolute returnUrl for the cashier. OPay requires an absolute URL; relative
 * mobile paths ("/") are only usable when the platform origin is configured.
 */
export function resolveReturnUrl(redirectUrl: string | undefined, base: string): string | null {
  const candidate = (redirectUrl ?? "").trim();
  if (/^https?:\/\//i.test(candidate)) return candidate;
  if (!base) return null;
  return `${base}${candidate.startsWith("/") ? candidate : `/${candidate}`}`;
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
      name: ctx.purpose === "WALLET_FUNDING" ? "Heedfx wallet funding" : `Heedfx ${ctx.purpose}`,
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

/** Map the OPay status taxonomy onto the platform's verification verdict. */
export function mapOpayStatus(status: string, amountTotalKobo?: number, currency?: string, orderNo?: string): VerificationResult {
  const s = String(status ?? "").toUpperCase();
  const base = {
    amount: typeof amountTotalKobo === "number" ? Math.round(amountTotalKobo) : undefined,
    currency: currency ?? undefined,
    providerRef: orderNo,
  };
  if (s === "SUCCESS") {
    const ok = (base.amount ?? 0) > 0 && (!base.currency || base.currency === "NGN");
    return {
      verified: ok,
      status: s,
      ...base,
      reason: ok ? undefined : `Provider status "${s}" but amount/currency not payable (${base.amount ?? "-"} ${base.currency ?? "?"})`,
    };
  }
  if (["PENDING", "INITIAL"].includes(s)) {
    return { verified: false, status: "PENDING", ...base, reason: "OPay has not confirmed this payment yet" };
  }
  if (["FAIL", "CLOSE", "CANCEL", "FAILED"].includes(s)) {
    return { verified: false, status: s, ...base, reason: `OPay reported "${s}"` };
  }
  return { verified: false, status: s || "UNKNOWN", ...base, reason: `Unknown OPay status "${status}"` };
}

async function opayFetch(path: string, bodyJson: string, bearer: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl()}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      MerchantId: merchantId(),
      "Content-Type": "application/json",
    },
    body: bodyJson,
    cache: "no-store",
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = { code: "PARSE", message: `Unparseable provider response (HTTP ${res.status})` };
  }
  return { ok: res.ok, status: res.status, body };
}

const SIGNATURE_HEADERS = ["x-opay-encrypted-body", "x-opay-signature", "x-opay-sign", "sign", "signature"];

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
    const res = await opayFetch("/cashier/create", sortedJson(payload), publicKey());
    if (!res.ok || res.body.code !== "00000") {
      const e = new Error(
        `OPay cashier rejected the order: ${String((res.body.message as string) ?? res.body.reason ?? `HTTP ${res.status}`)}`,
      ) as Error & { code?: string };
      e.code = "PROVIDER_REJECTED";
      throw e;
    }
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    const cashierUrl = typeof data.cashierUrl === "string" ? data.cashierUrl : "";
    if (!cashierUrl) {
      const e = new Error("OPay returned no cashierUrl") as Error & { code?: string };
      e.code = "PROVIDER_MALFORMED";
      throw e;
    }
    return {
      providerRef: String(data.orderNo ?? ctx.reference), // OPay orderNo; our reference travels with the order
      checkoutUrl: cashierUrl,
      mode: modeFor(baseUrl()),
      raw: { reference: ctx.reference, orderNo: data.orderNo ?? null, cashierUrl, evokeOpay: evokeApp() },
    };
  }

  /**
   * FR-PAY-002: validate the notification before trusting it. OPay's documented
   * scheme is HMAC-SHA512 over the payload with the merchant private key; the
   * signature arrives in a header (x-opay-encrypted-body / x-opay-signature /
   * sign / signature) or — on some merchant configs — in a body `sign` field.
   * We accept any of the known transports but ONLY against OPAY_PRIVATE_KEY.
   */
  verifyWebhook(headers: Record<string, string>, rawBody: string): WebhookVerdict {
    const key = privateKey();
    if (!key) return { valid: false, reason: "OPAY_PRIVATE_KEY not configured — OPay callbacks are rejected" };
    const lowered: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = String(v);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return { valid: false, reason: "OPay callback body is not valid JSON" };
    }
    // Candidate signed payloads: the raw delivery bytes, the canonical
    // key-sorted re-serialization (OPay signs the sorted form), and — for the
    // body `sign` field convention — the sorted form WITHOUT the sign field
    // (a signature cannot cover itself).
    const candidates = [rawBody, sortedJson(parsed)];
    if (parsed && typeof parsed === "object" && "sign" in parsed) {
      const { sign: _drop, ...rest } = parsed;
      candidates.push(sortedJson(rest));
    }
    const signatures = SIGNATURE_HEADERS.map((h) => lowered[h]).filter((v) => v && v.length > 0);
    if (typeof parsed.sign === "string" && parsed.sign) signatures.push(parsed.sign);
    if (signatures.length === 0) return { valid: false, reason: "OPay callback carried no signature header or sign field" };
    const expected = candidates.map((c) => opayHmac(c, key));
    const matched = signatures.some((sig) => expected.some((exp) => timingSafeHexEqual(exp, sig)));
    if (!matched) return { valid: false, reason: "OPay callback signature mismatch" };
    // The status query is the money-movement gate (FR-PAY-003); the callback
    // itself only needs reference + status context for routing and audit.
    const reference = String(parsed.reference ?? "");
    if (!reference) return { valid: false, reason: "OPay callback body missing reference" };
    return { valid: true, event: String(parsed.type ?? "payment"), data: parsed };
  }

  /**
   * FR-PAY-003: never trust the callback alone — confirm with OPay
   * server-to-server. Status auth = HMAC-SHA512(sorted body, PRIVATE_KEY) as
   * the bearer token plus the MerchantId header.
   */
  async verifyTransaction(reference: string): Promise<VerificationResult> {
    if (!this.isConfigured()) {
      return { verified: false, status: "UNCONFIGURED", reason: "OPay keys not configured" };
    }
    const body = { country: country(), reference };
    const res = await opayFetch("/cashier/status", sortedJson(body), opayHmac(sortedJson(body), privateKey()));
    if (!res.ok || res.body.code !== "00000") {
      return { verified: false, status: "ERROR", reason: String((res.body.message as string) ?? `HTTP ${res.status}`) };
    }
    const data = (res.body.data ?? {}) as Record<string, unknown>;
    const amount = (data.amount ?? {}) as Record<string, unknown>;
    return mapOpayStatus(
      String(data.status ?? ""),
      typeof amount.total === "number" ? amount.total : Number(amount.total ?? NaN) || undefined,
      typeof amount.currency === "string" ? amount.currency : undefined,
      typeof data.orderNo === "string" ? data.orderNo : undefined,
    );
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
