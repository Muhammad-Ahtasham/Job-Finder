import type * as SentryTypes from '@sentry/node';

/**
 * The SDK is a heavy import (it pulls in OpenTelemetry), so it is loaded only when a DSN is set:
 * with Sentry off, no process pays for it.
 */
let Sentry: typeof SentryTypes | undefined;

export interface SentryOptions {
  /** Without a DSN nothing is initialised and nothing is ever sent. */
  dsn?: string;
  environment?: string;
  release?: string;
  tracesSampleRate?: number;
  /** "api" | "worker": tags every event. */
  service: string;
}

const REDACTED = '[redacted]';
const SENSITIVE_KEY =
  /pass(word)?|secret|token|cookie|authorization|api[-_]?key|session|signature/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Recursively blanks sensitive keys and e-mail addresses. Bounded depth: never throws. */
export function scrub<T>(value: T, depth = 0): T {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return value.replace(EMAIL, '[email]') as T;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1)) as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : scrub(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

/**
 * Removes everything that could identify a person or carry a credential before an event leaves
 * the process: cookies and auth headers, request bodies, the query string, the user, and any
 * e-mail address in a message. Request ids are kept: they are how an event is joined to logs.
 */
export function scrubEvent<E extends SentryTypes.ErrorEvent>(event: E): E {
  if (event.request) {
    delete event.request.cookies;
    delete event.request.data;
    delete event.request.query_string;
    if (event.request.headers) {
      const kept: Record<string, string> = {};
      for (const [k, v] of Object.entries(event.request.headers)) {
        if (!SENSITIVE_KEY.test(k)) kept[k] = v as string;
      }
      event.request.headers = kept;
    }
    if (event.request.url) event.request.url = event.request.url.split('?')[0];
  }
  delete event.user;
  if (event.message) event.message = scrub(event.message);
  if (event.exception?.values) {
    for (const v of event.exception.values) if (v.value) v.value = scrub(v.value);
  }
  if (event.extra) event.extra = scrub(event.extra);
  if (event.contexts) event.contexts = scrub(event.contexts);
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      data: scrub(b.data),
      message: scrub(b.message),
    }));
  }
  return event;
}

let enabled = false;

/** Returns true when Sentry is active. Safe to call with no DSN (a no-op). */
export function initSentry(options: SentryOptions): boolean {
  if (!options.dsn) return false;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Sentry = require('@sentry/node') as typeof SentryTypes;
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    tracesSampleRate: options.tracesSampleRate ?? 0,
    beforeSend: (event) => scrubEvent(event),
    initialScope: { tags: { service: options.service } },
  });
  enabled = true;
  return true;
}

export const sentryEnabled = () => enabled;

/** Reports an error with a correlation id; nothing happens when Sentry is off. */
export function captureError(
  error: unknown,
  context: { requestId?: string; correlationId?: string; tags?: Record<string, string> } = {},
): void {
  if (!enabled || !Sentry) return;
  const sdk = Sentry;
  sdk.withScope((scope) => {
    if (context.requestId) scope.setTag('request_id', context.requestId);
    if (context.correlationId) scope.setTag('correlation_id', context.correlationId);
    for (const [k, v] of Object.entries(context.tags ?? {})) scope.setTag(k, v);
    sdk.captureException(error);
  });
}

/** Flushes pending events (call before the process exits). */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (enabled && Sentry) await Sentry.flush(timeoutMs);
}
