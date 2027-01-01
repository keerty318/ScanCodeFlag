import type { NextConfig } from "next";

/**
 * Security headers for every response. CSP is limited to directives that
 * don't need nonces (frame-ancestors, base-uri, form-action, object-src) so
 * Next.js and Firebase keep working; script-src hardening with nonces is a
 * documented follow-up (docs/security.md).
 */
export const SECURITY_HEADERS = [
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

const nextConfig: NextConfig = {
  // The patch engine parses code with the TypeScript compiler API on the server;
  // load it from node_modules instead of bundling it.
  serverExternalPackages: ["typescript"],
  // The E2E journey's dev server uses its own dist dir (see playwright.config.ts).
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  experimental: {
    // Usage logs (≤ 10 MB, MAX_USAGE_IMPORT_BYTES) are sent straight to a Server
    // Action and processed in memory, with no file storage; the action re-checks
    // the size before reading. 11 MB leaves room for the multipart envelope.
    serverActions: { bodySizeLimit: "11mb" },
    proxyClientMaxBodySize: "11mb",
  },
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
