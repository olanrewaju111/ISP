// POST /api/auth/logout
import { NextRequest, NextResponse } from "next/server";
import { revokeSession, SESSION_COOKIE } from "@/lib/auth";
import { handle, ok } from "@/lib/api";
import { logoutCookieOptions, revokeBeforeLogout } from "@/lib/logout-policy";

type StaffLogoutDependencies = {
  readToken: (req: NextRequest) => string | undefined;
  revoke: (token: string) => Promise<unknown>;
};

export function createStaffLogoutHandler(deps: StaffLogoutDependencies) {
  return async function POST(req: NextRequest): Promise<NextResponse> {
    return handle(async () => {
      const token = deps.readToken(req);
      await revokeBeforeLogout(token, deps.revoke);
      const res = ok({ loggedOut: true });
      res.cookies.set(SESSION_COOKIE, "", logoutCookieOptions());
      return res;
    });
  };
}

export const POST = createStaffLogoutHandler({
  readToken: (req) => req.cookies.get(SESSION_COOKIE)?.value,
  revoke: revokeSession,
});
