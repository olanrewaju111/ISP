import { NextRequest, NextResponse } from "next/server";
import { handle, ok, assertBrowserMutationOrigin } from "@/lib/api";
import { logoutCookieOptions, revokeBeforeLogout, revokeLogoutCredentials, bearerTokenFromHeader } from "@/lib/logout-policy";

type StaffLogoutDependencies = {
  cookieName: string;
  readToken: (req: NextRequest) => string | undefined;
  revoke: (token: string) => Promise<unknown>;
};

export function createStaffLogoutHandler(deps: StaffLogoutDependencies) {
  return async function POST(req: NextRequest): Promise<NextResponse> {
    return handle(async () => {
      if (deps.readToken(req)) assertBrowserMutationOrigin(req);
      const token = deps.readToken(req);
      await revokeBeforeLogout(token, deps.revoke);
      const res = ok({ loggedOut: true });
      res.cookies.set(deps.cookieName, "", logoutCookieOptions());
      return res;
    });
  };
}

type CustomerLogoutDependencies = {
  cookieName: string;
  revokeCredential: (credential: string) => Promise<unknown>;
};

export function createCustomerLogoutHandler(deps: CustomerLogoutDependencies) {
  return async function POST(req: NextRequest): Promise<NextResponse> {
    return handle(async () => {
      const bearerToken = bearerTokenFromHeader(req.headers.get("authorization"));
      const cookieToken = req.cookies.get(deps.cookieName)?.value;
      if (!bearerToken && cookieToken) assertBrowserMutationOrigin(req);
      try {
        await revokeLogoutCredentials([bearerToken, cookieToken], deps.revokeCredential);
      } catch (error) {
        // A failed DB revocation must never be reported as a successful logout.
        // Do not clear the browser cookie: the credential may still be live.
        console.error("[customer-logout] session revocation failed", error instanceof Error ? error.name : "UNKNOWN");
        return NextResponse.json(
          { ok: false, error: { code: "INTERNAL", message: "We could not complete your request right now. Please try again in a moment." } },
          { status: 500 },
        );
      }
      const res = NextResponse.json({ ok: true, data: { loggedOut: true } });
      res.cookies.set(deps.cookieName, "", logoutCookieOptions());
      return res;
    });
  };
}
