// Unit tests — OPay app-to-app payment rail (FR-PAY-001/002/003/007).
// Covers: key-sorted JSON serialization (OPay's documented signing form),
// HMAC-SHA512 signature generation, cashier-create payload shape (kobo
// amounts, evokeOpay app handoff), the OPay status mapping, and the webhook
// signature gate across the known transports. No network — the adapter's
// wire calls are exercised only through pure helpers here.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { createHmac } from "node:crypto";
import {
  sortedJson,
  opayHmac,
  opayCallbackHmac,
  opayCallbackSigningString,
  resolveReturnUrl,
  buildCreatePayload,
  mapOpayStatus,
  opayAdapter,
} from "../../../src/lib/payments/opay";
import { getAdapter, listProviders } from "../../../src/lib/payments";

const PRIV = "OPAYPRV-test-private-key-0123456789abcdef";

const ENV_BACKUP: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) {
  if (!(k in ENV_BACKUP)) ENV_BACKUP[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

beforeAll(() => {
  setEnv("OPAY_PRIVATE_KEY", PRIV);
  setEnv("OPAY_MERCHANT_ID", "256621051120756");
  setEnv("OPAY_PUBLIC_KEY", "OPAYPUB-test-public-key");
  setEnv("OPAY_BASE_URL", "https://testapi.opaycheckout.com/api/v1/international");
  setEnv("OPAY_PAY_METHOD", "OPay");
  setEnv("OPAY_EVOKE_APP", "1");
  setEnv("HFX_PUBLIC_BASE_URL", "https://pay.heedfx.ng");
});
afterAll(() => {
  for (const [k, v] of Object.entries(ENV_BACKUP)) setEnv(k, v);
});

describe("OPay sorted JSON (documented signing form)", () => {
  test("sorts keys alphabetically at every level", () => {
    const body = { reference: "PAY-000001", amount: { currency: "NGN", total: 400 }, country: "NG" };
    expect(sortedJson(body)).toBe('{"amount":{"currency":"NGN","total":400},"country":"NG","reference":"PAY-000001"}');
  });
  test("arrays keep order, primitives pass through", () => {
    expect(sortedJson({ list: ["b", "a"], n: 7, s: "x", t: true, z: null })).toBe(
      '{"list":["b","a"],"n":7,"s":"x","t":true,"z":null}',
    );
  });
});

describe("OPay HMAC-SHA512", () => {
  test("matches the documented hash_hmac('sha512', sortedJson, privateKey)", () => {
    const payload = sortedJson({ country: "NG", reference: "PAY-000002" });
    const expected = createHmac("sha512", PRIV).update(payload).digest("hex");
    expect(opayHmac(payload, PRIV)).toBe(expected);
    // key rotation changes the signature; payload stability keeps it stable
    expect(opayHmac(payload, "other-key")).not.toBe(expected);
    expect(opayHmac(payload, PRIV)).toBe(opayHmac(payload, PRIV));
  });
});

describe("OPay absolute returnUrl resolution", () => {
  test("same-origin absolute URLs are accepted but external origins are rejected", () => {
    expect(resolveReturnUrl("https://pay.heedfx.ng/portal", "https://pay.heedfx.ng")).toBe("https://pay.heedfx.ng/portal");
    expect(resolveReturnUrl("https://evil.example/portal", "https://pay.heedfx.ng")).toBeNull();
  });
  test("relative paths join the configured platform origin", () => {
    expect(resolveReturnUrl("/portal", "https://pay.heedfx.ng")).toBe("https://pay.heedfx.ng/portal");
    expect(resolveReturnUrl("portal", "https://pay.heedfx.ng")).toBe("https://pay.heedfx.ng/portal");
  });
  test("relative path with no configured origin refuses honestly", () => {
    expect(resolveReturnUrl("/", "")).toBeNull();
  });
  test("protocol-relative and credential-bearing return URLs are rejected", () => {
    expect(resolveReturnUrl("//evil.example/path", "https://pay.heedfx.ng")).toBeNull();
    expect(resolveReturnUrl("https://user:pass@pay.heedfx.ng/path", "https://pay.heedfx.ng")).toBeNull();
  });
});

describe("OPay cashier-create payload (kobo, evokeOpay app handoff)", () => {
  const ctx = {
    reference: "PAY-000003",
    amount: 250_000, // ₦2,500.00 in kobo
    currency: "NGN",
    purpose: "WALLET_FUNDING",
    customer: { name: "Adebayo Ogundimu", email: "demo@heedfx.test", phone: "08031234567" },
    returnUrl: "https://pay.heedfx.ng/portal",
    callbackUrl: "https://pay.heedfx.ng/api/payments/opay/webhook",
  };

  test("integer kobo amount, reference, country and product", () => {
    const p = buildCreatePayload(ctx) as Record<string, any>;
    expect(p.amount).toEqual({ currency: "NGN", total: 250000 });
    expect(p.reference).toBe("PAY-000003");
    expect(p.country).toBe("NG");
    expect(p.returnUrl).toBe("https://pay.heedfx.ng/portal");
    expect(p.callbackUrl).toBe("https://pay.heedfx.ng/api/payments/opay/webhook");
    expect(p.product.name).toContain("wallet funding");
  });
  test("evokeOpay is requested by default (the app handoff)", () => {
    expect((buildCreatePayload(ctx) as Record<string, any>).evokeOpay).toBe(true);
  });
  test("OPAY_EVOKE_APP=0 keeps the pure web flow", () => {
    setEnv("OPAY_EVOKE_APP", "0");
    expect((buildCreatePayload(ctx) as Record<string, any>).evokeOpay).toBeUndefined();
    setEnv("OPAY_EVOKE_APP", "1");
  });
  test("payMethod defaults to the OPay wallet rail; ALL omits the filter", () => {
    expect((buildCreatePayload(ctx) as Record<string, any>).payMethod).toBe("OPay");
    setEnv("OPAY_PAY_METHOD", "ALL");
    expect((buildCreatePayload(ctx) as Record<string, any>).payMethod).toBeUndefined();
    setEnv("OPAY_PAY_METHOD", "OPay");
  });
  test("customer contact maps into userInfo (only what exists)", () => {
    const p = buildCreatePayload(ctx) as Record<string, any>;
    expect(p.userInfo).toEqual({ userName: "Adebayo Ogundimu", userEmail: "demo@heedfx.test", userPhone: "08031234567" });
    const minimal = buildCreatePayload({ ...ctx, customer: { name: "Walk-in" } }) as Record<string, any>;
    expect(minimal.userInfo).toEqual({ userName: "Walk-in" });
  });
});

describe("OPay status mapping", () => {
  test("SUCCESS with kobo amount + NGN verifies", () => {
    const r = mapOpayStatus("SUCCESS", 250000, "NGN", "OD12345");
    expect(r.verified).toBe(true);
    expect(r.amount).toBe(250000);
    expect(r.providerRef).toBe("OD12345");
  });
  test("SUCCESS with a wrong currency never verifies", () => {
    expect(mapOpayStatus("SUCCESS", 250000, "USD", "OD1").verified).toBe(false);
    expect(mapOpayStatus("SUCCESS", 0, "NGN", "OD1").verified).toBe(false);
  });
  test("pending-ish states report PENDING without verification", () => {
    expect(mapOpayStatus("PENDING").verified).toBe(false);
    expect(mapOpayStatus("INITIAL").status).toBe("PENDING");
    expect(mapOpayStatus("pending", 100, "NGN").status).toBe("PENDING");
  });
  test("terminal declines keep their provider status", () => {
    for (const s of ["FAIL", "CLOSE", "CANCEL"]) {
      const r = mapOpayStatus(s);
      expect(r.verified).toBe(false);
      expect(r.status).toBe(s);
    }
  });
  test("unknown statuses never verify", () => {
    expect(mapOpayStatus("").verified).toBe(false);
    expect(mapOpayStatus("WEIRD", 100, "NGN").verified).toBe(false);
  });
});

describe("OPay v1 webhook signature gate", () => {
  const payload = {
    amount: "250000",
    currency: "NGN",
    reference: "PAY-000004",
    refunded: false,
    status: "SUCCESS",
    timestamp: "2026-12-20T12:00:00Z",
    token: null,
    transactionId: "TXN-OPAY-999",
  };

  function signedBody(data: Record<string, unknown> = payload) {
    return JSON.stringify({
      type: "transaction-status",
      payload: data,
      sha512: opayCallbackHmac(data, PRIV),
    });
  }

  test("uses OPay's documented canonical field order", () => {
    expect(opayCallbackSigningString(payload)).toBe(
      '{Amount:"250000",Currency:"NGN",Reference:"PAY-000004",Refunded:f,Status:"SUCCESS",Timestamp:"2026-12-20T12:00:00Z",Token:"",TransactionID:"TXN-OPAY-999"}',
    );
  });

  test("accepts a correctly signed nested OPay v1 callback", () => {
    const result = opayAdapter.verifyWebhook({}, signedBody());
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.event).toBe("transaction-status");
      expect(result.data.reference).toBe("PAY-000004");
    }
  });

  test("rejects tampering and an incorrect signature", () => {
    expect(
      opayAdapter.verifyWebhook({}, signedBody().replace("250000", "250001")).valid,
    ).toBe(false);

    const wrong = JSON.stringify({
      type: "transaction-status",
      payload,
      sha512: opayCallbackHmac(payload, "wrong-key"),
    });
    expect(opayAdapter.verifyWebhook({}, wrong).valid).toBe(false);
  });

  test("rejects malformed JSON, missing signature and unsupported event", () => {
    expect(opayAdapter.verifyWebhook({}, "{").valid).toBe(false);

    expect(opayAdapter.verifyWebhook({}, JSON.stringify({
      type: "other-event",
      payload,
      sha512: opayCallbackHmac(payload, PRIV),
    })).valid).toBe(false);

    expect(opayAdapter.verifyWebhook({}, JSON.stringify({
      type: "transaction-status",
      payload,
    })).valid).toBe(false);
  });

  test("rejects malformed signed payload field types and values", () => {
    const invalidPayloads: Record<string, unknown>[] = [
      { ...payload, amount: 250000 },
      { ...payload, amount: "0" },
      { ...payload, amount: "0250000" },
      { ...payload, amount: "250.00" },
      { ...payload, amount: "9007199254740992" },
      { ...payload, reference: 123 },
      { ...payload, transactionId: null },
      { ...payload, currency: "USD" },
      { ...payload, refunded: "false" },
      { ...payload, token: { value: "unexpected" } },
      { ...payload, status: "" },
      { ...payload, timestamp: " " },
    ];

    for (const invalid of invalidPayloads) {
      const body = JSON.stringify({
        type: "transaction-status",
        payload: invalid,
        sha512: "a".repeat(128),
      });
      expect(opayAdapter.verifyWebhook({}, body).valid).toBe(false);
      expect(() => opayCallbackSigningString(invalid)).toThrow();
    }
  });

  test("does not accept legacy header-signature conventions", () => {
    const legacyBody = JSON.stringify({
      reference: "PAY-000004",
      orderNo: "OD999",
      status: "SUCCESS",
      country: "NG",
    });
    const legacySignature = opayHmac(legacyBody, PRIV);

    expect(opayAdapter.verifyWebhook(
      { "x-opay-signature": legacySignature },
      legacyBody,
    ).valid).toBe(false);
  });

  test("refuses to run without OPAY_PRIVATE_KEY", () => {
    setEnv("OPAY_PRIVATE_KEY", undefined);
    const result = opayAdapter.verifyWebhook({}, signedBody());
    expect(result.valid).toBe(false);
    expect(result.reason).toContain("OPAY_PRIVATE_KEY");
    setEnv("OPAY_PRIVATE_KEY", PRIV);
  });
});

describe("OPay registry wiring", () => {
  test("OPAY resolves through the factory and lists in provider summaries", () => {
    const a = getAdapter("OPAY");
    expect(a.code).toBe("OPAY");
    expect(a.label).toBe("OPay");
    expect(a.real).toBe(true);
    expect(a.isConfigured()).toBe(true); // env seeded in beforeAll
    const codes = listProviders().map((p) => p.code);
    expect(codes).toContain("OPAY");
    expect(codes).toContain("FLUTTERWAVE");
  });
  test("unknown provider codes still fail loudly", () => {
    expect(() => getAdapter("PAYSTACK")).toThrow();
  });

  test("propagates payment correlation into provider lifecycle logs without logging the merchant reference", async () => {
    const envKeys = ["HFX_LOG_ENABLED", "HFX_LOG_PROVIDER_ENABLED", "HFX_LOG_LEVEL"] as const;
    const previous = new Map<string, string | undefined>();
    for (const key of envKeys) previous.set(key, process.env[key]);
    const lines: string[] = [];
    const originalLog = console.log, originalWarn = console.warn, originalError = console.error;
    const originalFetch = globalThis.fetch;
    process.env.HFX_LOG_ENABLED = "1";
    process.env.HFX_LOG_PROVIDER_ENABLED = "1";
    process.env.HFX_LOG_LEVEL = "debug";
    console.log = ((line: string) => lines.push(String(line))) as typeof console.log;
    console.warn = ((line: string) => lines.push(String(line))) as typeof console.warn;
    console.error = ((line: string) => lines.push(String(line))) as typeof console.error;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({
        code: "00000",
        data: { reference: "PAY-PRIVATE-REFERENCE", status: "SUCCESS",
          amount: { currency: "NGN", total: 100 }, orderNo: "OPAY-ORDER-1" },
      }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      await opayAdapter.verifyTransaction("PAY-PRIVATE-REFERENCE", {
        correlationId: "payment-correlation-unit-456", operation: "verification",
      });
      const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.some((event) => event.event === "opay.request_started" &&
        event.correlationId === "payment-correlation-unit-456" && event.operation === "verification")).toBe(true);
      expect(events.some((event) => event.event === "opay.response_received" &&
        event.correlationId === "payment-correlation-unit-456")).toBe(true);
      expect(lines.join("\n")).not.toContain("PAY-PRIVATE-REFERENCE");
      expect(lines.join("\n")).not.toContain(PRIV);
    } finally {
      console.log = originalLog; console.warn = originalWarn; console.error = originalError;
      globalThis.fetch = originalFetch;
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

});
