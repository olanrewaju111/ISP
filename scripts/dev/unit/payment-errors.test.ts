import { strict as assert } from "node:assert";
import { safePaymentInitiationFailure, safeRefundOutcomeReason } from "@/lib/payment-errors";
import { promoFailureAudit } from "@/lib/promo-audit";
import { processorAuditSummary } from "@/lib/processor-audit";
import { safeProviderRequestId } from "@/lib/provider-log-metadata";

const providerError = Object.assign(
  new Error("Provider rejected request for saheed@example.com: https://gateway.invalid/?token=secret"),
  { code: "PROVIDER_REJECTED" },
);
const result = safePaymentInitiationFailure(providerError);
assert.equal(result.code, "PROVIDER_REJECTED");
assert.equal(result.errorClass, "Error");
assert.equal(result.failureReason, "Payment provider initiation failed (PROVIDER_REJECTED)");
assert.ok(!JSON.stringify(result).includes("saheed@example.com"));
assert.ok(!JSON.stringify(result).includes("gateway.invalid"));
assert.ok(!JSON.stringify(result).includes("secret"));

const unsafeCode = safePaymentInitiationFailure(Object.assign(new Error("raw"), { code: "bad code\nsecret" }));
assert.equal(unsafeCode.code, "PROVIDER_ERROR");
assert.equal(unsafeCode.failureReason, "Payment provider initiation failed (PROVIDER_ERROR)");

const credentialShapedCode = safePaymentInitiationFailure(
  Object.assign(new Error("raw"), { code: "ABCD1234_SECRET_TOKEN" }),
);
assert.equal(credentialShapedCode.code, "PROVIDER_ERROR");
assert.equal(credentialShapedCode.errorClass, "Error");

const hostileName = safePaymentInitiationFailure({
  name: "AuthorizationBearerTokenSecret",
  code: "PROVIDER_REJECTED",
});
assert.equal(hostileName.errorClass, "UnknownError");

const unknown = safePaymentInitiationFailure("provider failed");
assert.equal(unknown.errorClass, "UnknownError");
assert.equal(unknown.publicMessage.length < 200, true);
console.log("payment initiation error privacy tests passed");

const rawProviderMessage = "Authorization: Bearer secret; customer saheed@example.com";
for (const status of ["SUBMITTED", "REJECTED", "UNKNOWN"] as const) {
  const safeReason = safeRefundOutcomeReason(status);
  assert.ok(!safeReason.includes("secret"));
  assert.ok(!safeReason.includes("saheed@example.com"));
  assert.ok(!safeReason.includes(rawProviderMessage));
}
assert.equal(safeRefundOutcomeReason("SUBMITTED"), "Provider accepted the refund request; settlement is not yet confirmed");
assert.equal(safeRefundOutcomeReason("REJECTED"), "Provider rejected the refund request");
assert.equal(safeRefundOutcomeReason("UNKNOWN"), "Provider refund outcome is unknown; reconciliation is required");
console.log("payment refund outcome privacy tests passed");
const promoFailure = promoFailureAudit("reservation", new Error("provider secret must not persist"), true);
assert.equal(promoFailure.reason, "Promo validation failed");
assert.equal(promoFailure.errorClass, "PromoError");
assert.ok(!JSON.stringify(promoFailure).includes("provider secret"));

const processorSummary = processorAuditSummary({
  correlationId: "processor-test",
  activation: { activated: 1 },
  renewal: { attempted: 1, renewed: 1, failed: 0 },
  expiry: { expired: 0 },
  accounting: { sessions: 2, usageAddedMb: 10, anomalies: ["SESSION_PRIVATE_ID", "NAS_PRIVATE_ID"] },
  fup: { evaluated: 0, enforced: 0, notified: 0 },
  paymentExpiry: { expired: 0 },
  voucherExpiry: { expired: 0 },
  rolloverSweep: { forfeited: 0, mb: 0 },
  ticketSla: { escalated: 0 },
  reportMaterialisation: { snapshots: 0 },
  adCampaignSweep: { endedExpired: 0, endedExhausted: 0 },
} as any);
assert.equal(processorSummary.accounting.anomalyCount, 2);
assert.equal("anomalies" in processorSummary.accounting, false);
assert.ok(!JSON.stringify(processorSummary).includes("SESSION_PRIVATE_ID"));
console.log("promo and processor audit privacy tests passed");

const fallbackRequestId = "server-correlation-id";
const validTraceId = "550e8400-e29b-41d4-a716-446655440000";
assert.equal(safeProviderRequestId(validTraceId, fallbackRequestId), validTraceId);
assert.equal(safeProviderRequestId(validTraceId.toUpperCase(), fallbackRequestId), validTraceId);
assert.equal(safeProviderRequestId("customer@example.com", fallbackRequestId), fallbackRequestId);
assert.equal(safeProviderRequestId("x".repeat(4096), fallbackRequestId), fallbackRequestId);
assert.equal(safeProviderRequestId("trace-id\\nforged", fallbackRequestId), fallbackRequestId);
assert.equal(safeProviderRequestId(null, fallbackRequestId), fallbackRequestId);
console.log("provider request ID privacy tests passed");
