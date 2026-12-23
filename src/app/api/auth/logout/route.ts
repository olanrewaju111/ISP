// POST /api/auth/logout
import { NextRequest, NextResponse } from "next/server";
import { revokeSession, SESSION_COOKIE } from "@/lib/auth";
import { handle, ok } from "@/lib/api";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const token = req.cookies.get(SESSION_COOKIE)?.value;
    if (token) await revokeSession(token);
    const res = ok({ loggedOut: true });
    res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: shouldUseSecureCookie(), path: "/", maxAge: 0 });
    return res;
  });
}
