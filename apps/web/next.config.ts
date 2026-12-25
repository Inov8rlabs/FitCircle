import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: {
    // Reduce peak RAM during `next build` + type-checking on Vercel build containers.
    webpackMemoryOptimizations: true,
  },
  async redirects() {
    return [
      {
        // Android (Digital Asset Links) and iOS (apple-app-site-association)
        // fetch their verification files directly from each declared host and
        // do not follow redirects. Keep the apex-to-www redirect for every
        // other path.
        source: '/:path((?!\\.well-known/(?:assetlinks\\.json|apple-app-site-association)$).*)',
        has: [{ type: 'host', value: 'fitcircle.ai' }],
        destination: 'https://www.fitcircle.ai/:path',
        permanent: false,
      },
    ];
  },
  // The build type-checks app code only: with ~1,000 test files included it ran out
  // of memory on Vercel's 8 GB machine. `tsc --noEmit` still covers the tests.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  eslint: {
    // Temporarily ignore ESLint errors during builds
    // TODO: Fix all ESLint errors and remove this
    ignoreDuringBuilds: true,
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    dangerouslyAllowSVG: true,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**.cloudinary.com',
      },
      {
        protocol: 'https',
        hostname: '**.githubusercontent.com',
      },
      {
        protocol: 'https',
        hostname: 'api.dicebear.com',
      },
      {
        protocol: 'https',
        hostname: 'avatars.dicebear.com',
      },
      {
        protocol: 'https',
        hostname: '**.supabase.co',
      },
      {
        protocol: 'https',
        hostname: 'via.placeholder.com',
      },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
      {
        // Authenticated API responses must never be reused from a shared HTTP
        // cache: iOS URLCache / browsers key by URL, not by Authorization, so a
        // cached response would be served to the next account on the device.
        source: '/api/(.*)',
        headers: [{ key: 'Cache-Control', value: 'private, no-store' }],
      },
      {
        // iOS universal links: the AASA file has no extension, so declare its type.
        source: '/.well-known/apple-app-site-association',
        headers: [
          { key: 'Content-Type', value: 'application/json' },
          { key: 'Cache-Control', value: 'public, max-age=3600' },
        ],
      },
      {
        source: '/sw.js',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
          {
            key: 'Content-Type',
            value: 'application/javascript; charset=utf-8',
          },
        ],
      },
    ];
  },
};

// Wrap with Sentry. org/project default to the real Sentry project so release
// creation works as soon as SENTRY_AUTH_TOKEN is set in Vercel; without the token
// the build plugin skips source-map upload (keeping local/preview builds clean).
// The runtime SDK stays inert until a DSN is set (see sentry.server.config.ts).
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG || 'inov8r-labs-inc',
  project: process.env.SENTRY_PROJECT || 'fitcircle-web-backend',
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  // NOTE: tunnelRoute is intentionally NOT used. This app's middleware matches
  // any extensionless path (incl. a tunnel route) and redirects/404s it, so the
  // tunnel endpoint never resolves and would silently drop ALL browser events.
  // Browser events therefore go directly to ingest.sentry.io (the default).
  // Strip the Sentry SDK's own noisy logger from the production bundle.
  disableLogger: true,
  // Upload a wider set of client bundles for complete source maps (token only).
  widenClientFileUpload: true,
});
