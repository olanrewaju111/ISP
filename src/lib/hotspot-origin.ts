import { NextRequest } from "next/server";

/**
 * Captive-portal browser POSTs are accepted only from the deployed portal
 * origins or the configured public origin. Localhost is a non-production
 * simulator exception. Requests without Origin remain available to native
 * clients; browsers that identify themselves as cross-site are always denied.
 */
export function isTrustedHotspotOrigin(req: NextRequest): boolean {
  if (req.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return false;
  const rawOrigin = req.headers.get("origin")?.trim();
  if (!rawOrigin) return true;

  let origin: URL;
  try { origin = new URL(rawOrigin); } catch { return false; }
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return false;

  const configured = process.env.HFX_PUBLIC_BASE_URL?.trim();
  let configuredOrigin: string | null = null;
  if (configured) {
    try {
      const publicUrl = new URL(configured);
      if (!publicUrl.username && !publicUrl.password &&
          (publicUrl.protocol === "https:" || process.env.NODE_ENV !== "production" && publicUrl.protocol === "http:")) {
        configuredOrigin = publicUrl.origin;
      }
    } catch {
      // Invalid public-origin configuration is not trusted.
    }
  }
  if (configuredOrigin === origin.origin) return true;
  if (process.env.NODE_ENV !== "production" && origin.origin === req.nextUrl.origin) return true;

  const deployedHosts = new Set([
    "hotspot.int.myworldconnect.com",
    "portal.int.myworldconnect.com",
    "gateway.int.myworldconnect.com",
  ]);
  if (deployedHosts.has(origin.hostname.toLowerCase()) && origin.port === "" &&
      (origin.protocol === "https:" || process.env.NODE_ENV !== "production" && origin.protocol === "http:")) return true;

  if (process.env.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1"].includes(origin.hostname) &&
      (origin.port === "" || origin.port === "3000") &&
      (origin.protocol === "http:" || origin.protocol === "https:")) return true;

  return false;
}
