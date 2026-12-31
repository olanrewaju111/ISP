import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // CI browser journeys reach the isolated dev server through loopback and
  // the portal hostname via a local TLS reverse proxy. These are development
  // origins only; production request-origin and CSP enforcement are unchanged.
  allowedDevOrigins: ["127.0.0.1", "portal.int.heedfx.com"],
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    }];
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  reactStrictMode: false,
};

export default nextConfig;
