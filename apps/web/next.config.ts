import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Shared types come from the workspace; keep it simple in Phase 0.
  output: 'standalone',
  // DAST finding (rule 10037): Next.js leaks "X-Powered-By: Next.js".
  poweredByHeader: false,
  // Security response headers (DAST gate, infra/zap/README.md). CSP is
  // pragmatic for the dev/MVP app (Next injects inline scripts/styles): the
  // goal is a present, non-trivial policy, tightened when the app stabilizes.
  async headers() {
    // The web client fetches the API cross-origin in dev (apps/web/src/lib/api.ts:
    // NEXT_PUBLIC_API_URL, default http://localhost:3001). CSP must allow that origin
    // or every client-side fetch is blocked in the browser.
    const apiOrigin = new URL(
      process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1',
    ).origin;
    // Chat WebSocket origin (ADR-0007): connect-src must list the ws origin
    // explicitly — a scheme-qualified source only matches its own scheme.
    const wsOrigin = new URL(
      process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:3001/api/v1/ws',
    ).origin;
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data:",
              "font-src 'self' data:",
              `connect-src 'self' ${apiOrigin} ${wsOrigin}`,
              "form-action 'self'",
              "object-src 'none'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
            ].join('; '),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
