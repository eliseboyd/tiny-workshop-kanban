import path from "path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The board lives at tinywork.shop/kanban; the apex is the home hub, which
  // rewrites /kanban/* (and the legacy apex API paths) to this app. basePath
  // and the domain move must land together — see
  // ~/repos/orchestrator/plans/homepage-cutover.md.
  basePath: "/kanban",
  // With basePath, Next only routes under /kanban; anything else on the
  // kanban host (the bare root above all — Vercel's "Visit" button, the
  // *.vercel.app URL, a typed kanban.tinywork.shop) falls through to Vercel's
  // own "404: NOT_FOUND" page rather than the app's. Send the root to the
  // board instead. basePath: false so the source is really "/", not "/kanban/".
  async redirects() {
    return [
      { source: "/", destination: "/kanban", basePath: false, permanent: false },
    ];
  },
  // Parent of the repo, so a locally linked ../design-system (@eliseboyd/design)
  // resolves during local dev; harmless when the dep is installed from git.
  turbopack: {
    root: path.join(__dirname, ".."),
  },
  experimental: {
    // allowedDevOrigins: ['tiny-workshop-kanban.local'], // Uncomment if needed for specific local setups
    serverActions: {
      bodySizeLimit: '5mb',
      // Served at tinywork.shop/kanban via home's rewrites: the browser's
      // Origin is the apex while x-forwarded-host is kanban.tinywork.shop,
      // and Next aborts the action (500 on /login) unless the apex is listed.
      allowedOrigins: ['tinywork.shop'],
    },
  },
  images: {
    // Serve AVIF where the browser supports it, fall back to WebP —
    // typically 30-50% smaller than the source PNG/JPEG on mobile.
    formats: ['image/avif', 'image/webp'],
    // Optimized <Image> sources verified against the DB: every stored
    // image_url is on merlin's Supabase storage (OG and AI images are
    // downloaded server-side and re-hosted there). The host moved from the
    // old Kanban project to merlin in the 2026-08 consolidation — if this
    // is not kept in step with the storage host, thumbnails break while
    // detail views keep working, since only the optimizer checks it. Remote
    // inspiration images render with `unoptimized`, which bypasses this
    // allowlist. The previous catch-all `hostname: '**'` let any origin use
    // the image optimizer (cost/abuse surface) and is removed — if a legacy
    // card cover ever 404s, re-add its host here.
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'image.pollinations.ai',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'qdhjpewnwtaqwnpkyacc.supabase.co',
        port: '',
        pathname: '/storage/v1/object/public/**',
      },
      {
        protocol: 'https',
        hostname: 'cdn.thingiverse.com',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: '**.makerworld.com',
        port: '',
        pathname: '/**',
      },
    ],
  },
  async headers() {
    return [
      // The service worker sits at /kanban/sw.js but has to control /kanban
      // itself (no trailing slash: the board's URL), which is above its own
      // directory. A browser only allows that scope with this header on the
      // script. Without it the registration falls back to /kanban/
      // (src/components/offline-mode.tsx) and the board opens from the
      // network again.
      {
        source: '/sw.js',
        headers: [{ key: 'Service-Worker-Allowed', value: '/kanban' }],
      },
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'origin-when-cross-origin',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
