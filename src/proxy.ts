import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { buildContentSecurityPolicy, nasFormActionOrigins } from "@/lib/csp";
import { getApplicationRootRoute } from "@/lib/host-routing";
import { db } from "@/lib/db";

/**
 * Next.js 16 Proxy runs before route rendering. Forwarding the per-request CSP
 * header lets Next.js attach the nonce to its framework-generated scripts.
 */
export async function proxy(request: NextRequest) {
  const nonce = Buffer.from(randomUUID()).toString("base64");
  const isDevelopment = process.env.NODE_ENV !== "production";
  let formActionOrigins: string[] = [];

  // Give each first-party application hostname its own clean root URL. This is
  // an internal rewrite (not a redirect), so the browser URL and query string
  // remain unchanged. Only GET/HEAD requests for the exact root are routed.
  const rootRoute = (request.method === "GET" || request.method === "HEAD")
    ? getApplicationRootRoute(request.nextUrl.hostname, request.nextUrl.pathname)
    : null;
  const routedUrl = rootRoute ? request.nextUrl.clone() : null;
  if (routedUrl && rootRoute) routedUrl.pathname = rootRoute;

  // The captive portal hands the browser back to the exact registered NAS
  // endpoint. Resolve only the selected NAS from the DB; never trust a
  // browser-supplied destination or permit a broad http: form-action source.
  // Use the effective path so hotspot root requests receive the same
  // registered-NAS CSP validation as requests made directly to /hotspot.
  const effectivePathname = rootRoute ?? request.nextUrl.pathname;
  if ((effectivePathname === "/hotspot" || effectivePathname.startsWith("/hotspot/")) && request.method === "GET") {
    const nasReference = request.nextUrl.searchParams.get("nas")?.trim() ?? "";
    if (nasReference.length > 0 && nasReference.length <= 60) {
      try {
        const nas = await db.nASDevice.findFirst({
          where: { OR: [{ code: nasReference }, { ipAddress: nasReference }] },
          select: { status: true, vendor: true, hotspotAddress: true, ipAddress: true },
        });
        if (nas?.status === "ONLINE") {
          const endpoint = nas.vendor === "MIKROTIK"
            ? nas.hotspotAddress
            : nas.hotspotAddress?.trim() || nas.ipAddress;
          formActionOrigins = nasFormActionOrigins(
            endpoint,
            request.nextUrl.searchParams.get("uamip"),
            request.nextUrl.searchParams.get("uamport"),
            isDevelopment,
          );
        }
      } catch {
        // Fail closed: the portal may render, but no unverified NAS form
        // destination is added to the CSP when the NAS registry is unavailable.
      }
    }
  }

  const policy = buildContentSecurityPolicy(nonce, isDevelopment, formActionOrigins);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);

  const response = routedUrl
    ? NextResponse.rewrite(routedUrl, { request: { headers: requestHeaders } })
    : NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  // Never let an intermediary replay nonce-bearing HTML to another request.
  if (request.method === "GET" && request.headers.get("accept")?.toLowerCase().includes("text/html")) {
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
