/** Central policy for authentication and bearer cookies. */
export function shouldUseSecureCookie(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  configured: string | undefined = process.env.AUTH_COOKIE_SECURE,
): boolean {
  const value = configured?.trim().toLowerCase();

  // An explicit, validated environment setting controls cookie transport.
  if (value === "true") return true;
  if (value === "false") return false;

  // Secure is the safe default in production; local HTTP development stays usable.
  return nodeEnv === "production";
}
