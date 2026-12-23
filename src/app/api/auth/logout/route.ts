// POST /api/auth/logout
import { NextRequest } from "next/server";
import { revokeSession, SESSION_COOKIE } from "@/lib/auth";
import { createStaffLogoutHandler } from "@/lib/logout-handlers";

export const POST = createStaffLogoutHandler({
  cookieName: SESSION_COOKIE,
  readToken: (req: NextRequest) => req.cookies.get(SESSION_COOKIE)?.value,
  revoke: revokeSession,
});
