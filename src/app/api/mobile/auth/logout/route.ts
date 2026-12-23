// POST /api/mobile/auth/logout — revoke the current customer session
import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { CUSTOMER_COOKIE } from "@/lib/customer-auth";
import { hashSessionToken, isSessionDigest } from "@/lib/session-token";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

export async function POST(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : req.cookies.get(CUSTOMER_COOKIE)?.value;
  if (token) {
    // Sessions are hashed at rest (sweep round 3) — match the digest, plus the
    // plaintext form for legacy rows not yet upgraded.
    await db.customerSession.updateMany({
      where: { token: isSessionDigest(token) ? token : { in: [hashSessionToken(token), token] } },
      data: { revokedAt: new Date() },
    });
  }
  const res = NextResponse.json({ ok: true, data: { loggedOut: true } });
  res.cookies.set(CUSTOMER_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: shouldUseSecureCookie(), maxAge: 0, path: "/" });
  return res;
}
