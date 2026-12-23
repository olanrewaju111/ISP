// Shared SSRF guard for any server-side fetch driven by operator-supplied URLs
// (MikroTik REST base URIs, ad target URLs). Adversarial sweep: the previous
// blocklist matching raw hostname strings was bypassed by IPv4-mapped IPv6
// literals ([::ffff:169.254.169.254]) and hostname tricks — this guard parses
// the address family properly, resolves DNS to every address and validates the
// full IP range set, so a DNS name is judged by where it actually points.
import { lookup } from "node:dns/promises";

const BLOCKED_V4_CIDRS: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255 || !/^\d+$/.test(p)) return null;
    n = n * 256 + v;
  }
  return n;
}

function inCidr(ipInt: number, base: string, bits: number): boolean {
  const baseInt = v4ToInt(base);
  if (baseInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateIpv4(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return true; // unparseable -> treat as private (fail closed)
  return BLOCKED_V4_CIDRS.some(([base, bits]) => inCidr(n, base, bits));
}

/** IPv6 in private / link-local / ULA / IPv4-mapped ranges, or any non-global scope. */
export function isPrivateIpv6(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!ip.includes(":")) return isPrivateIpv4(ip); // not IPv6 after all
  // IPv4-mapped / IPv4-compatible (::ffff:0:0/96 and ::0:0/96): judge the embedded v4
  const mapped = ip.match(/^(::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[2]);
  if (/^::ffff:/.test(ip)) {
    // hex form ::ffff:a9fe:a9fe — reconstruct the two v4 halves
    const tail = ip.slice(7).split(":");
    if (tail.length === 2) {
      const hi = parseInt(tail[0], 16), lo = parseInt(tail[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
    }
    return true; // mapped-prefixed hex we cannot decode -> fail closed
  }
  const blockedPrefixes = ["::", "::1", "fe8", "fe9", "fea", "feb", "fc", "fd", "ff"];
  if (blockedPrefixes.some((p) => ip.startsWith(p))) return true; // unspecified, loopback, link-local, ULA, multicast
  return false;
}

export type UrlGuardVerdict = { allowed: boolean; reason?: string };

/**
 * Validate that `raw` is an http(s) URL whose host is public: no loopback,
 * RFC1918, link-local, CGNAT, metadata or multicast targets — checked AFTER DNS
 * resolution of every returned address. Throws-free: callers receive a verdict.
 */
export async function checkPublicHttpUrl(raw: string): Promise<UrlGuardVerdict> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { allowed: false, reason: "URL must be absolute" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { allowed: false, reason: "URL must use http or https" };
  }
  // Userinfo in redirect destinations is misleading and can leak credentials
  // into Location headers or browser history; advertiser destinations never
  // need embedded usernames or passwords.
  if (url.username || url.password) {
    return { allowed: false, reason: "URL must not contain embedded credentials" };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!host) return { allowed: false, reason: "URL host is empty" };
  // Literal IP fast-path
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateIpv4(host)) {
    return { allowed: false, reason: "URL must not target loopback, link-local, private or metadata addresses" };
  }
  if (host.includes(":") && isPrivateIpv6(host)) {
    return { allowed: false, reason: "URL must not target loopback, link-local, private or metadata addresses" };
  }
  // Hostname: resolve to every address and judge where it actually points
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(":")) {
    if (!host.includes(".")) return { allowed: false, reason: "URL host must be a DNS name or public IP" };
    let addrs: { address: string; family: number }[];
    try {
      addrs = await lookup(host, { all: true, verbatim: true });
    } catch {
      return { allowed: false, reason: "URL host does not resolve" };
    }
    if (addrs.length === 0) return { allowed: false, reason: "URL host does not resolve" };
    for (const a of addrs) {
      if (a.family === 4 && isPrivateIpv4(a.address)) {
        return { allowed: false, reason: "URL host resolves to a private/loopback address" };
      }
      if (a.family === 6 && isPrivateIpv6(a.address)) {
        return { allowed: false, reason: "URL host resolves to a private/loopback address" };
      }
    }
  } else if (host.includes(":")) {
    // bracketed IPv6 literal — validated above via isPrivateIpv6
  }
  return { allowed: true };
}

/** Throwing variant for API routes. */
export async function assertPublicHttpUrl(raw: string, message = "URL must not target loopback, link-local, private or metadata addresses"): Promise<string> {
  const verdict = await checkPublicHttpUrl(raw);
  if (!verdict.allowed) {
    const { ApiError } = await import("@/lib/api");
    throw new ApiError("VALIDATION", verdict.reason === "URL must be absolute" || verdict.reason === "URL must use http or https" ? verdict.reason : message);
  }
  return raw.trim();
}
