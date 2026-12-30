import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { handle, ok, ApiError, assertBrowserMutationOrigin } from "@/lib/api";
import { CUSTOMER_COOKIE, loginCustomer } from "@/lib/customer-auth";
import { clientIp, enforceRateLimitStrict } from "@/lib/rate-limit";
import { shouldUseSecureCookie } from "@/lib/auth-cookie";

// Browser-only portal login. Native apps retain /api/mobile/auth/login and its
// deliberate bearer-token response; browser credentials are delivered only as
// an HttpOnly cookie and never echoed in readable JSON.
export async function POST(req: NextRequest) {
  return handle(async () => {
    // Resolve the browser-facing origin using the trusted reverse-proxy
    // metadata. req.nextUrl may describe the internal HTTP upstream URL.
    assertBrowserMutationOrigin(req);
    const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new ApiError("UNSUPPORTED_MEDIA_TYPE", "Expected application/json", 415);
    }
    const body = await req.json();
    if (!body.email || !body.password) {
      throw new ApiError("VALIDATION", "email and password are required");
    }
    const email = String(body.email).trim().toLowerCase();
    const ip = clientIp(req);
    await enforceRateLimitStrict(`login:portal-ip:${ip}`, 30, 60_000);
    await enforceRateLimitStrict(`login:portal:${ip}:${createHash("sha256").update(email).digest("hex")}`, 10);
    await enforceRateLimitStrict(`login:portal-acct:${createHash("sha256").update(email).digest("hex")}`, 10);
    const session = await loginCustomer(
      String(body.email),
      String(body.password),
      "MyWorldConnect web portal",
      ip,
    );
    const res = ok({ expiresAt: session.expiresAt, evictedSessions: session.evicted }, 200);
    res.cookies.set(CUSTOMER_COOKIE, session.token, {
      httpOnly: true,
      sameSite: "lax",
      expires: session.expiresAt,
      path: "/",
      secure: shouldUseSecureCookie(),
    });
    res.headers.set("Cache-Control", "no-store, private");
    return res;
  });
}
