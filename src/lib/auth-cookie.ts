/** Central fail-closed policy for authentication and bearer cookies. */
export function shouldUseSecureCookie(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  configured: string | undefined = process.env.AUTH_COOKIE_SECURE,
): boolean {
  // TLS is mandatory for production even if an environment override is wrong.
  return nodeEnv === "production" || configured === "true";
}
