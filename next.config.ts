import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // The isolated CI browser journey reaches the dev server through loopback.
  // Allow that exact host for Next.js HMR; this setting is development-only
  // and does not relax production request-origin or CSP enforcement.
  allowedDevOrigins: ["127.0.0.1"],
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
