import { randomUUID } from "node:crypto";
import { requestLogMetadata } from "@/lib/http-request-metadata";
import { NextRequest, NextResponse } from "next/server";
import { buildContentSecurityPolicy, nasFormActionOrigins } from "@/lib/csp";
import { getApplicationRootRoute } from "@/lib/host-routing";
import { db } from "@/lib/db";

/**
 * Next.js 16 Proxy runs before route rendering. Forwarding the per-request CSP
 * header lets Next.js attach the nonce to its framework-generated scripts.
 */
export async function proxy(request: NextRequest) {
  const started = Date.now();
  // The browser may carry one UUID across the voucher-connect and NAS
  // handback legs. It is correlation metadata only (never authorization); reject
  // arbitrary strings and generate an edge ID when no valid flow ID is supplied.
  const suppliedTraceId = request.headers.get("x-mwc-trace-id") ?? "";
  const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(suppliedTraceId)
    ? suppliedTraceId
    : randomUUID();
  const nonce = Buffer.from(randomUUID()).toString("base64");
  const isDevelopment = process.env.NODE_ENV !== "production";
  let formActionOrigins: string[] = [];

  // Use the incoming Host header for virtual-host routing. In some deployment
  // topologies NextRequest.nextUrl is built from an internal upstream URL and
  // its hostname is not the browser-facing virtual host. Exact allowlisting in
  // getApplicationRootRoute keeps this header from enabling arbitrary rewrites.
  const requestHost = request.headers.get("host") ?? "";
  const rootRoute = (request.method === "GET" || request.method === "HEAD")
    ? getApplicationRootRoute(requestHost, request.nextUrl.pathname)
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
  requestHeaders.set("x-mwc-trace-id", requestId);
  const isApiRequest = request.nextUrl.pathname === "/api" || request.nextUrl.pathname.startsWith("/api/");
  if (!isApiRequest) {
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", policy);
  }

  // One authoritative Next.js 16 interception layer handles both page security
  // and API request correlation. Record bounded metadata only: never log raw
  // paths, query values, or arbitrary header values supplied by the caller.
  if (/^(1|true|yes|on)$/i.test(process.env.HFX_LOG_ENABLED ?? "false") &&
      /^(1|true|yes|on)$/i.test(process.env.HFX_LOG_HTTP_ENABLED ?? "true")) {
    try {
      const requestMetadata = requestLogMetadata(
        request.nextUrl.pathname,
        request.nextUrl.searchParams,
        request.headers.get("content-type"),
      );

      console.log(JSON.stringify({
        timestamp: new Date().toISOString(), level: "info", service: process.env.HFX_LOG_SERVICE ?? "myworldconnect",
        category: "http", event: "request.received", requestId, method: request.method,
        ...requestMetadata, durationMs: Date.now() - started,
      }));
    } catch {
      // Request handling and security headers must not depend on log output.
    }
  }

  const response = routedUrl
    ? NextResponse.rewrite(routedUrl, { request: { headers: requestHeaders } })
    : NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("x-mwc-trace-id", requestId);
  response.headers.set("server-timing", `mwc-proxy;dur=${Date.now() - started}`);
  if (!isApiRequest) response.headers.set("Content-Security-Policy", policy);
  // Never let an intermediary replay nonce-bearing HTML to another request.
  if (request.method === "GET" && request.headers.get("accept")?.toLowerCase().includes("text/html")) {
    response.headers.set("Cache-Control", "private, no-store, max-age=0");
  }
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
