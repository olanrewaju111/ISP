/**
 * Resolve the internal page for clean root URLs on first-party application
 * hostnames. The admin application already owns "/", so it needs no rewrite.
 *
 * The caller supplies the incoming Host header, which may include a port.
 * Exact hostname matching prevents suffix tricks such as
 * portal.int.heedfx.com.attacker.test. Only the root path is mapped.
 */
export function getApplicationRootRoute(hostHeader: string, pathname: string): string | null {
  if (pathname !== "/") return null;

  // Host is a DNS name here (not an IPv6 literal); strip only a numeric port
  // and one optional trailing DNS dot before exact allowlist matching.
  const hostname = hostHeader.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

  switch (hostname) {
    case "portal.int.heedfx.com":
      return "/portal";
    case "agent.int.heedfx.com":
      return "/agent";
    case "gateway.int.heedfx.com":
    case "hotspot.int.heedfx.com":
      return "/hotspot";
    default:
      return null;
  }
}
