// POST /api/mobile/auth/logout — revoke every credential presented by this client
import { db } from "@/lib/db";
import { CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { createCustomerLogoutHandler } from "@/lib/logout-handlers";

export const POST = createCustomerLogoutHandler({
  cookieName: CUSTOMER_COOKIE,
  revokeCredential: async (credential) => {
    // Sessions are hashed at rest (sweep round 3) — match the digest, plus the
    // plaintext form for legacy rows not yet upgraded.
    return db.customerSession.updateMany({
      where: { token: isSessionDigest(credential) ? credential : { in: [hashSessionToken(credential), credential] } },
      data: { revokedAt: new Date() },
    });
  },
});
