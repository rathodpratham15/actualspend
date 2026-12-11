import { withSentryConfig } from "@sentry/nextjs";
import type { NextConfig } from "next";

// Security headers on every response. The CSP is deliberately limited to
// directives that can't break Next/Plaid/Sentry inline scripts: it blocks
// framing (clickjacking), <base>/<object> injection. A full script-src CSP
// needs per-request nonces and is a separate piece of work.
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  images: {
    remotePatterns: [
      // Google profile pictures from OAuth sign-in.
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
      // Clearbit Logo API — merchant brand logos on the onboarding grocery step.
      { protocol: "https", hostname: "logo.clearbit.com" },
    ],
  },
};

// Wrap with Sentry. The plugin is a no-op when SENTRY_AUTH_TOKEN isn't set —
// keeps local builds quiet. In production set:
//   SENTRY_DSN, NEXT_PUBLIC_SENTRY_DSN, SENTRY_ORG, SENTRY_PROJECT, SENTRY_AUTH_TOKEN
// The auth token gates source-map upload; without it errors still arrive,
// they're just unminified.
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
  // Upload source maps in production builds only.
  widenClientFileUpload: true,
  disableLogger: true,
  // Tunnel client requests through this Next route to avoid ad-blockers
  // eating Sentry traffic.
  tunnelRoute: "/monitoring",
});
