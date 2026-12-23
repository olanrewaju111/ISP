import { shouldUseSecureCookie } from "@/lib/auth-cookie";

/** Await revocation before reporting logout success; failures must reach the caller. */
export async function revokeBeforeLogout(
  token: string | undefined,
  revoke: (credential: string) => Promise<unknown>,
): Promise<void> {
  if (token) await revoke(token);
}

/**
 * Revoke every credential presented on the logout request. Browser clients can
 * carry both a Bearer token and a cookie; revoking only the preferred Bearer
 * credential while clearing the cookie would leave the cookie session live.
 */
export async function revokeLogoutCredentials(
  credentials: Array<string | undefined>,
  revoke: (credential: string) => Promise<unknown>,
): Promise<void> {
  const unique = [...new Set(credentials.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
  const outcomes = await Promise.allSettled(unique.map((credential) => revoke(credential)));
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

/** Extract an RFC-compatible Bearer credential (scheme matching is case-insensitive). */
export function bearerTokenFromHeader(header: string | null): string | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token || undefined;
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
