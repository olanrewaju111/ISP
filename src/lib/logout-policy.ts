import { shouldUseSecureCookie } from "@/lib/auth-cookie";

/** Await revocation before reporting logout success; failures must reach the caller. */
export async function revokeBeforeLogout(
  token: string | undefined,
  revoke: (credential: string) => Promise<unknown>,
): Promise<void> {
  if (token) await revoke(token);
}

/** Shared cookie-clearing attributes must match the authentication cookie contract. */
export function logoutCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: shouldUseSecureCookie(),
    maxAge: 0,
    path: "/",
  };
}
