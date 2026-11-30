import { randomUUID } from 'node:crypto';

/** What a correlation id may look like: short, URL-safe. Anything else is replaced, never echoed. */
const VALID = /^[\w.-]{1,64}$/;

export const newCorrelationId = (): string => randomUUID();

/** Accepts a caller-supplied id only if it is well-formed (it ends up in logs and headers). */
export function sanitizeCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && VALID.test(value) ? value : undefined;
}

/**
 * Paths that must never appear in logs. Shared by the API and the worker so both redact the same
 * things.
 */
export const LOG_REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-ops-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.apiKey',
  '*.secret',
  '*.signature',
];
