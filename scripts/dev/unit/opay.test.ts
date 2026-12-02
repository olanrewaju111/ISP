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

describe("OPay webhook signature gate", () => {
  const body = JSON.stringify({ reference: "PAY-000004", orderNo: "OD999", status: "SUCCESS", country: "NG" });
  const sig = opayHmac(body, PRIV);
  const sortedSig = opayHmac(sortedJson(JSON.parse(body)), PRIV);

  test("accepts the header signature over the raw body", () => {
    for (const h of ["x-opay-signature", "x-opay-encrypted-body", "sign", "signature"]) {
      expect(opayAdapter.verifyWebhook({ [h]: sig }, body).valid).toBe(true);
    }
  });
  test("accepts the canonical key-sorted form and a body sign field", () => {
    expect(opayAdapter.verifyWebhook({ "x-opay-signature": sortedSig }, body).valid).toBe(true);
    // body `sign` convention: the signature covers the fields EXCLUDING the sign field itself
    const obj = { reference: "PAY-000004", orderNo: "OD999", status: "SUCCESS", country: "NG" };
    const signOverFields = opayHmac(sortedJson(obj), PRIV);
    const signed = JSON.stringify({ ...obj, sign: signOverFields });
    expect(opayAdapter.verifyWebhook({}, signed).valid).toBe(true);
  });
  test("rejects a tampered body (signature recompute mismatch)", () => {
    const tampered = body.replace("SUCCESS", "PENDING");
    expect(opayAdapter.verifyWebhook({ "x-opay-signature": sig }, tampered).valid).toBe(false);
  });
  test("rejects wrong key, missing signature and missing reference", () => {
    expect(opayAdapter.verifyWebhook({ "x-opay-signature": opayHmac(body, "wrong-key") }, body).valid).toBe(false);
    expect(opayAdapter.verifyWebhook({}, body).valid).toBe(false);
    expect(opayAdapter.verifyWebhook({ "x-opay-signature": opayHmac("{}", PRIV) }, "{}").valid).toBe(false);
  });
  test("refuses to run without OPAY_PRIVATE_KEY (no silent acceptance)", () => {
    setEnv("OPAY_PRIVATE_KEY", undefined);
    const v = opayAdapter.verifyWebhook({ "x-opay-signature": sig }, body);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain("OPAY_PRIVATE_KEY");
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
});
