import { strict as assert } from "node:assert";
import { safePaymentInitiationFailure } from "@/lib/payment-errors";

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
