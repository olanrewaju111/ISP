/**
 * Resolve the clean root URL for each first-party MyWorldConnect application.
 *
 * The caller supplies URL.hostname (which excludes a port). Exact hostname
 * matching prevents suffix tricks such as portal.int.heedfx.com.attacker.test.
 * Only the root path is mapped; deeper routes remain owned by their app.
 */
export function getApplicationRootRoute(hostname: string, pathname: string): string | null {
  if (pathname !== "/") return null;

  switch (hostname.toLowerCase().replace(/\.$/, "")) {
    case "admin.int.heedfx.com":
      return "/";
    case "portal.int.heedfx.com":
      return "/portal";
    case "agent.int.heedfx.com":
      return "/agent";
    case "hotspot.int.heedfx.com":
      return "/hotspot";
    default:
      return null;
  }
}
