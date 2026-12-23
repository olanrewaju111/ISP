// POST /api/mobile/auth/logout — revoke the current customer session
import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { logoutCookieOptions, revokeBeforeLogout } from "@/lib/logout-policy";

export async function POST(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : req.cookies.get(CUSTOMER_COOKIE)?.value;
  await revokeBeforeLogout(token, async (credential) => {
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
