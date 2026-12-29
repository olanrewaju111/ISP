// Flutterwave adapter contract tests. Network calls are stubbed; no merchant credentials
// or external payment requests are used by this suite.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { flutterwaveAdapter } from "../../../src/lib/payments/flutterwave";

const TEST_KEY = "FLWSECK_TEST-unit-test-secret-X";
const LIVE_KEY = "FLWSECK-unit-test-live-secret";
const WEBHOOK_HASH = "unit-test-webhook-secret-which-is-not-a-real-credential";

const ENV_KEYS = [
  "FLUTTERWAVE_SECRET_KEY",
  "FLUTTERWAVE_SECRET_HASH",
  "FLUTTERWAVE_BASE_URL",
  "HFX_PUBLIC_BASE_URL",
] as const;
const originalEnv = new Map<string, string | undefined>();
const originalFetch = globalThis.fetch;

function setEnv(name: (typeof ENV_KEYS)[number], value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(() => {
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);
  setEnv("FLUTTERWAVE_SECRET_KEY", TEST_KEY);
  setEnv("FLUTTERWAVE_SECRET_HASH", WEBHOOK_HASH);
  setEnv("FLUTTERWAVE_BASE_URL", undefined);
  setEnv("HFX_PUBLIC_BASE_URL", "https://qa.myworldconnect.example");
});

beforeEach(() => {
  // Tests deliberately mutate provider configuration; isolate every case.
  setEnv("FLUTTERWAVE_SECRET_KEY", TEST_KEY);
  setEnv("FLUTTERWAVE_SECRET_HASH", WEBHOOK_HASH);
  setEnv("FLUTTERWAVE_BASE_URL", undefined);
  setEnv("HFX_PUBLIC_BASE_URL", "https://qa.myworldconnect.example");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  for (const [key, value] of originalEnv) setEnv(key, value);
});

describe("Flutterwave configuration and mode", () => {
  test("reports TEST only for the documented test-key suffix", () => {
    expect(flutterwaveAdapter.configSummary().mode).toBe("TEST");
    setEnv("FLUTTERWAVE_SECRET_KEY", LIVE_KEY);
    expect(flutterwaveAdapter.configSummary().mode).toBe("LIVE");
  });

  test("reports unconfigured without exposing or fabricating credentials", () => {
    setEnv("FLUTTERWAVE_SECRET_KEY", undefined);
    const summary = flutterwaveAdapter.configSummary();
    expect(summary.configured).toBe(false);
    expect(summary.mode).toBe("SIMULATED");
    expect(JSON.stringify(summary)).not.toContain(TEST_KEY);
    expect(JSON.stringify(summary)).not.toContain(WEBHOOK_HASH);
  });
});

describe("Flutterwave webhook authentication", () => {
  test("accepts the configured verif-hash and a valid event envelope", () => {
    const verdict = flutterwaveAdapter.verifyWebhook(
      { "verif-hash": WEBHOOK_HASH },
      JSON.stringify({ event: "charge.completed", data: { tx_ref: "PAY-UNIT-1" } }),
    );
    expect(verdict.valid).toBe(true);
    expect(verdict.event).toBe("charge.completed");
    expect(verdict.data?.tx_ref).toBe("PAY-UNIT-1");
  });

  test("rejects missing configuration, missing hash and mismatched hash", () => {
    setEnv("FLUTTERWAVE_SECRET_HASH", undefined);
    expect(flutterwaveAdapter.verifyWebhook(
      { "verif-hash": WEBHOOK_HASH },
      JSON.stringify({ event: "charge.completed" }),
    ).valid).toBe(false);

    setEnv("FLUTTERWAVE_SECRET_HASH", WEBHOOK_HASH);
    expect(flutterwaveAdapter.verifyWebhook(
      {},
      JSON.stringify({ event: "charge.completed" }),
    ).valid).toBe(false);
    expect(flutterwaveAdapter.verifyWebhook(
      { "verif-hash": "wrong-secret" },
      JSON.stringify({ event: "charge.completed" }),
    ).valid).toBe(false);
  });

  test("rejects malformed JSON and envelopes without an event", () => {
    expect(flutterwaveAdapter.verifyWebhook({ "verif-hash": WEBHOOK_HASH }, "{").valid).toBe(false);
    expect(flutterwaveAdapter.verifyWebhook(
      { "verif-hash": WEBHOOK_HASH },
      JSON.stringify({ data: { tx_ref: "PAY-UNIT-1" } }),
    ).valid).toBe(false);
  });
});

describe("Flutterwave hosted checkout initiation", () => {
  test("sends naira amount, merchant reference and same-origin HTTPS return URL", async () => {
    let requestUrl = "";
    let requestInit: RequestInit | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestInit = init;
      return jsonResponse({ status: "success", data: { link: "https://checkout.flutterwave.com/test-session" } });
    }) as typeof fetch;

    const result = await flutterwaveAdapter.initiate({
      reference: "PAY-UNIT-2",
      amount: 125_000,
      currency: "NGN",
      purpose: "WALLET_FUNDING",
      customer: { name: "QA Customer", email: "qa@example.invalid" },
      redirectUrl: "/portal",
    });

    expect(requestUrl).toBe("https://api.flutterwave.com/v3/payments");
    expect(new Headers(requestInit?.headers).get("authorization")).toBe(`Bearer ${TEST_KEY}`);
    const payload = JSON.parse(String(requestInit?.body));
    expect(payload.tx_ref).toBe("PAY-UNIT-2");
    expect(payload.amount).toBe(1250);
    expect(payload.currency).toBe("NGN");
    expect(payload.redirect_url).toBe("https://qa.myworldconnect.example/portal");
    expect(result.mode).toBe("TEST");
    expect(result.checkoutUrl).toBe("https://checkout.flutterwave.com/test-session");
  });

  test("refuses checkout when the canonical HTTPS return origin is missing", async () => {
    setEnv("HFX_PUBLIC_BASE_URL", "");
    await expect(flutterwaveAdapter.initiate({
      reference: "PAY-UNIT-3",
      amount: 1000,
      currency: "NGN",
      purpose: "WALLET_FUNDING",
      customer: { name: "QA Customer" },
      redirectUrl: "/portal",
    })).rejects.toThrow("valid HTTPS HFX_PUBLIC_BASE_URL");
  });

  test("does not accept a provider response without a checkout link", async () => {
    globalThis.fetch = (async () => jsonResponse({ status: "success", data: {} })) as typeof fetch;
    await expect(flutterwaveAdapter.initiate({
      reference: "PAY-UNIT-4",
      amount: 1000,
      currency: "NGN",
      purpose: "WALLET_FUNDING",
      customer: { name: "QA Customer" },
      redirectUrl: "/portal",
    })).rejects.toThrow("no checkout link");
  });
});

describe("Flutterwave server-to-server transaction verification", () => {
  test("requires exact merchant reference and reports captured amount in kobo", async () => {
    let requestedUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return jsonResponse({
        status: "success",
        data: {
          id: 987654,
          tx_ref: "PAY/UNIT 5",
          status: "successful",
          currency: "NGN",
          amount: 1500,
          amount_charged: 1499.5,
        },
      });
    }) as typeof fetch;

    const result = await flutterwaveAdapter.verifyTransaction("PAY/UNIT 5");
    expect(requestedUrl).toContain("reference=PAY%2FUNIT%205");
    expect(result.verified).toBe(true);
    expect(result.amount).toBe(149950);
    expect(result.currency).toBe("NGN");
    expect(result.providerRef).toBe("987654");
  });

  test("fails closed for wrong reference, non-success status and non-NGN currency", async () => {
    globalThis.fetch = (async () => jsonResponse({
      status: "success",
      data: { tx_ref: "OTHER-REF", status: "successful", currency: "NGN", amount_charged: 100 },
    })) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-6")).status).toBe("REFERENCE_MISMATCH");

    globalThis.fetch = (async () => jsonResponse({
      status: "success",
      data: { tx_ref: "PAY-UNIT-6", status: "pending", currency: "NGN", amount_charged: 100 },
    })) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-6")).verified).toBe(false);

    globalThis.fetch = (async () => jsonResponse({
      status: "success",
      data: { tx_ref: "PAY-UNIT-6", status: "successful", currency: "USD", amount_charged: 100 },
    })) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-6")).verified).toBe(false);
  });

  test("distinguishes not-found from provider errors", async () => {
    globalThis.fetch = (async () => jsonResponse({ status: "error", message: "No transaction found" }, 404)) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-7")).status).toBe("NOT_FOUND");

    globalThis.fetch = (async () => jsonResponse({ status: "error", message: "temporarily unavailable" }, 503)) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-7")).status).toBe("ERROR");
  });

  test("returns UNCONFIGURED without making a network request", async () => {
    setEnv("FLUTTERWAVE_SECRET_KEY", undefined);
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return jsonResponse({});
    }) as typeof fetch;
    expect((await flutterwaveAdapter.verifyTransaction("PAY-UNIT-8")).status).toBe("UNCONFIGURED");
    expect(called).toBe(false);
  });
});
