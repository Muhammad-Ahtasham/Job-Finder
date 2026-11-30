/**
 * Security headers for every page. The UI talks only to its own origin (Next proxies /api), so
 * the policy can be tight:
 *  - nothing is framed (clickjacking), nothing is `<object>`/`<embed>`ded, forms post to self;
 *  - scripts and styles only from self. `'unsafe-inline'` is needed because Next.js emits inline
 *    bootstrap scripts and styles; removing it needs per-request nonces (documented as an
 *    outstanding hardening step). `'unsafe-eval'` is allowed in development only (React refresh).
 *  - HSTS only in production: it would pin http://localhost for two years in development.
 */
export function securityHeaders(production: boolean): { key: string; value: string }[] {
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${production ? '' : " 'unsafe-eval'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(production ? ['upgrade-insecure-requests'] : []),
  ].join('; ');

  return [
    { key: 'Content-Security-Policy', value: csp },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    ...(production
      ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]
      : []),
  ];
}
