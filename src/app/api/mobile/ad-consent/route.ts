// PATCH /api/mobile/ad-consent — BR-042 privacy control: the customer explicitly
// opts in or out of advertising on the CUSTOMER_APP surface. Consent is stored
// on the account (adConsent + adConsentAt) and gates /api/ads/serve; opting out
// takes effect immediately (no new impressions can be counted for this viewer).
import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCustomer } from "@/lib/customer-auth";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const ctx = await requireCustomer(req);
    const body = await req.json().catch(() => null);
    const adConsent = body?.adConsent;
    if (typeof adConsent !== "boolean") throw new ApiError("VALIDATION", "adConsent must be a boolean");
    const account = await db.customerAccount.update({
      where: { id: ctx.account.id },
      data: { adConsent, adConsentAt: new Date() },
    });
    await audit({
      actor: null,
      action: adConsent ? "AD_CONSENT_GRANTED" : "AD_CONSENT_REVOKED",
      entityType: "CustomerAccount",
      entityId: account.id,
      after: { adConsent, adConsentAt: account.adConsentAt?.toISOString() ?? null },
    });
    return ok({ adConsent: account.adConsent, adConsentAt: account.adConsentAt });
  });
}
