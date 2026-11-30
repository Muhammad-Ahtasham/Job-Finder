import { describe, expect, it } from 'vitest';
import { securityHeaders } from '../src/lib/security-headers';

const value = (headers: { key: string; value: string }[], key: string) =>
  headers.find((h) => h.key === key)?.value;

describe('securityHeaders', () => {
  it('forbids framing, plugins and cross-origin connections, in every environment', () => {
    for (const production of [true, false]) {
      const headers = securityHeaders(production);
      const csp = value(headers, 'Content-Security-Policy')!;
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toMatch(/\*|http:|https:/); // no wildcard or foreign origin anywhere
      expect(value(headers, 'X-Frame-Options')).toBe('DENY');
      expect(value(headers, 'X-Content-Type-Options')).toBe('nosniff');
      expect(value(headers, 'Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    }
  });

  it('allows eval only in development, and pins HTTPS only in production', () => {
    const dev = securityHeaders(false);
    const prod = securityHeaders(true);
    expect(value(dev, 'Content-Security-Policy')).toContain("'unsafe-eval'");
    expect(value(prod, 'Content-Security-Policy')).not.toContain("'unsafe-eval'");
    expect(value(prod, 'Content-Security-Policy')).toContain('upgrade-insecure-requests');
    expect(value(dev, 'Strict-Transport-Security')).toBeUndefined();
    expect(value(prod, 'Strict-Transport-Security')).toMatch(/max-age=\d{8,}/);
  });
});
