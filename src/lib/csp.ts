import { isIP } from "node:net";

function isPrivateIpv4(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const [a, b, c, d] = host.split(".").map(Number);
  const privateRange = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!privateRange) return false;
  if ((a === 10 && ((b === 0 && c === 0 && d === 0) || (b === 255 && c === 255 && d === 255))) ||
      (a === 172 && b === 16 && c === 0 && d === 0) ||
      (a === 172 && b === 31 && c === 255 && d === 255) ||
      (a === 192 && b === 168 && c === 0 && d === 0) ||
      (a === 192 && b === 168 && c === 255 && d === 255)) return false;
  return true;
}

function isInternalNasHostname(host: string): boolean {
  const labels = host.toLowerCase().split(".");
  return host.length <= 253 && labels.length >= 3 &&
    labels.every((label) => label.length >= 1 && label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) &&
    host.toLowerCase().endsWith(".int.myworldconnect.com");
}

/**
 * Resolve only the exact registered private NAS form destination. The client
 * cannot nominate an arbitrary form-action origin; UAM IP/port are accepted
 * only when they exactly match that NAS record.
 */
export function nasFormActionOrigins(
  registeredEndpoint: string | null | undefined,
  uamip?: string | null,
  uamport?: string | null,
  isDevelopment = false,
): string[] {
  const endpoint = (registeredEndpoint ?? "").trim();
  const match = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/.exec(endpoint);
  if (!match) return [];

  const host = match[1].toLowerCase();
  const explicitPort = Boolean(match[2]);
  const port = Number(match[2] ?? "80");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];

  const privateHost = isPrivateIpv4(host) || isInternalNasHostname(host) ||
    (isDevelopment && explicitPort && host === "127.0.0.1");
  if (!privateHost) return [];

  const origins = new Set<string>([
    new URL(`http://${host}${explicitPort ? `:${port}` : ""}`).origin,
  ]);

  const uamIp = (uamip ?? "").trim();
  const uamPortText = String(uamport ?? "");
  const uamPort = Number(uamPortText);
  const registeredUamPort = Number(match[2] ?? "3990");
  if (isPrivateIpv4(uamIp) && uamIp === host &&
      /^\d{1,5}$/.test(uamPortText) &&
      Number.isInteger(uamPort) && uamPort >= 1 && uamPort <= 65535 &&
      uamPort === registeredUamPort) {
    origins.add(new URL(`http://${uamIp}:${uamPort}`).origin);
  }

  return [...origins];
}

/**
 * Request-scoped CSP builder. The script nonce is generated once per request
 * in src/proxy.ts and passed to Next.js in the forwarded request CSP header.
 */
export function buildContentSecurityPolicy(
  nonce: string,
  isDevelopment = false,
  formActionOrigins: readonly string[] = [],
): string {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(nonce) || nonce.length < 20) {
    throw new Error("Invalid CSP nonce");
  }

  const safeFormActions = formActionOrigins.filter((origin) => {
    try {
      const url = new URL(origin);
      return url.protocol === "http:" && url.origin === origin &&
        (isPrivateIpv4(url.hostname) || isInternalNasHostname(url.hostname) ||
          (isDevelopment && url.hostname === "127.0.0.1"));
    } catch {
      return false;
    }
  });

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
    `form-action 'self'${safeFormActions.length ? ` ${safeFormActions.join(" ")}` : ""}`,
    "frame-ancestors 'none'",
  ].join("; ");
}
