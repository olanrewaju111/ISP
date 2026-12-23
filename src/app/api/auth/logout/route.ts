// POST /api/auth/logout
import { NextRequest, NextResponse } from "next/server";
import { revokeSession, SESSION_COOKIE } from "@/lib/auth";
import { handle, ok } from "@/lib/api";
import { logoutCookieOptions, revokeBeforeLogout } from "@/lib/logout-policy";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const token = req.cookies.get(SESSION_COOKIE)?.value;
    await revokeBeforeLogout(token, revokeSession);
    const res = ok({ loggedOut: true });
    res.cookies.set(SESSION_COOKIE, "", logoutCookieOptions());
    return res;
  });
}
