/**
 * Request-scoped CSP builder. The script nonce is generated once per request
 * in proxy.ts and passed to Next.js in the forwarded request CSP header.
 */
export function buildContentSecurityPolicy(nonce: string, isDevelopment = false): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(nonce) || nonce.length < 20) {
    throw new Error("Invalid CSP nonce");
  }

  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    // The application uses React style attributes and component-generated
    // inline styles. Keep this exception limited to styles, never scripts.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https: wss:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' http://10.32.0.1",
    "frame-ancestors 'none'",
  ].join("; ");
}
