// POST /api/mobile/auth/logout — revoke every credential presented by this client
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { bearerTokenFromHeader, logoutCookieOptions, revokeLogoutCredentials } from "@/lib/logout-policy";

export async function POST(req: NextRequest) {
  const bearerToken = bearerTokenFromHeader(req.headers.get("authorization"));
  const cookieToken = req.cookies.get(CUSTOMER_COOKIE)?.value;
  await revokeLogoutCredentials([bearerToken, cookieToken], async (credential) => {
    // Sessions are hashed at rest (sweep round 3) — match the digest, plus the
    // plaintext form for legacy rows not yet upgraded.
    return db.customerSession.updateMany({
      where: { token: isSessionDigest(credential) ? credential : { in: [hashSessionToken(credential), credential] } },
      data: { revokedAt: new Date() },
    });
  });
  const res = NextResponse.json({ ok: true, data: { loggedOut: true } });
  res.cookies.set(CUSTOMER_COOKIE, "", logoutCookieOptions());
  return res;
}
