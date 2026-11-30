import path from 'node:path';
import type { NextConfig } from 'next';
import { loadRootDotenv } from '@jobfinder/config';
import { securityHeaders } from './src/lib/security-headers';

// Share the repo-root .env with the other apps (Next only auto-loads apps/web/.env*).
loadRootDotenv();

const apiInternalUrl = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Container builds (see /Dockerfile): a self-contained server with only the files it uses.
  // The tracing root is the monorepo root so workspace packages are included.
  ...(process.env.NEXT_STANDALONE === '1'
    ? { output: 'standalone' as const, outputFileTracingRoot: path.join(__dirname, '../..') }
    : {}),
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders(process.env.NODE_ENV === 'production') }];
  },
  async rewrites() {
    // The browser only ever talks to the web origin; Next proxies /api/* to the API.
    // This keeps the session cookie first-party (no CORS, no cross-site cookies).
    return [{ source: '/api/:path*', destination: `${apiInternalUrl}/api/:path*` }];
  },
};

export default nextConfig;
