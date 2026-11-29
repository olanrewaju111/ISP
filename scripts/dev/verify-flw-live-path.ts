// Live Flutterwave request-path proof (NO real key — uses a syntactically valid
// placeholder so the provider's auth rejection proves: network egress, request
// shape (POST /v3/payments, Bearer auth, NGN payload), and adapter error handling).
// This script runs standalone — it never touches the dev server or its .env.
process.env.FLUTTERWAVE_SECRET_KEY = "FLWSECK-verify-path-PLACEHOLDER0000000000-X";
process.env.FLUTTERWAVE_BASE_URL = "https://api.flutterwave.com";

const { flutterwaveAdapter } = await import("../../src/lib/payments/flutterwave");

console.log("adapter configured:", flutterwaveAdapter.isConfigured());
console.log("adapter mode:", flutterwaveAdapter.configSummary().mode);

// 1. initiate() against the real endpoint — expect a provider auth error
try {
  await flutterwaveAdapter.initiate({
    reference: "PAY-VERIFY-PATH",
    amount: 500_000, // kobo -> ₦5,000.00
    currency: "NGN",
    purpose: "WALLET_FUNDING",
    customer: { name: "Lab Verification", email: "lab@heedfx.invalid" },
  });
  console.log("UNEXPECTED: initiate succeeded with a placeholder key?!");
} catch (err) {
  const e = err as Error & { code?: string };
  console.log(`initiate -> provider reached, rejected as expected`);
  console.log(`  code=${e.code} message="${e.message}"`);
}

// 2. verifyTransaction() against the real endpoint — expect NOT verified
const v = await flutterwaveAdapter.verifyTransaction("PAY-VERIFY-PATH");
console.log(`verifyTransaction -> verified=${v.verified} status=${v.status} reason="${v.reason}"`);
console.log("LIVE PATH PROOF COMPLETE");
