// POST /api/mobile/auth/logout — revoke every credential presented by this client
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { bearerTokenFromHeader, logoutCookieOptions, revokeLogoutCredentials } from "@/lib/logout-policy";

type CustomerLogoutDependencies = {
  revokeCredential: (credential: string) => Promise<unknown>;
};

export function createCustomerLogoutHandler(deps: CustomerLogoutDependencies) {
  return async function POST(req: NextRequest): Promise<NextResponse> {
    const bearerToken = bearerTokenFromHeader(req.headers.get("authorization"));
    const cookieToken = req.cookies.get(CUSTOMER_COOKIE)?.value;
    try {
      await revokeLogoutCredentials([bearerToken, cookieToken], deps.revokeCredential);
    } catch (error) {
      // A failed DB revocation must never be reported as a successful logout.
      // Do not clear the browser cookie: the credential may still be live.
      console.error("[customer-logout] session revocation failed", error);
      return NextResponse.json(
        { ok: false, error: { code: "INTERNAL", message: "We could not complete your request right now. Please try again in a moment." } },
        { status: 500 },
      );
    }
    const res = NextResponse.json({ ok: true, data: { loggedOut: true } });
    res.cookies.set(CUSTOMER_COOKIE, "", logoutCookieOptions());
    return res;
  };
}

export const POST = createCustomerLogoutHandler({
  revokeCredential: async (credential) => {
    // Sessions are hashed at rest (sweep round 3) — match the digest, plus the
    // plaintext form for legacy rows not yet upgraded.
    return db.customerSession.updateMany({
      where: { token: isSessionDigest(credential) ? credential : { in: [hashSessionToken(credential), credential] } },
      data: { revokedAt: new Date() },
    });
  },
});
