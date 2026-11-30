import { describe, expect, it } from 'vitest';
import {
  LOG_REDACT_PATHS,
  UsageRecorder,
  initSentry,
  readUsage,
  sanitizeCorrelationId,
  scrub,
  scrubEvent,
  sentryEnabled,
  usageKey,
  type RedisLike,
} from '../src';

class FakeRedis implements RedisLike {
  hashes = new Map<string, Record<string, number>>();
  ttl = new Map<string, number>();
  fail = false;
  multi() {
    const ops: (() => void)[] = [];
    const pipe = {
      hincrby: (key: string, field: string, n: number) => {
        ops.push(() => {
          const h = this.hashes.get(key) ?? {};
          h[field] = (h[field] ?? 0) + n;
          this.hashes.set(key, h);
        });
        return pipe;
      },
      expire: (key: string, s: number) => {
        ops.push(() => this.ttl.set(key, s));
        return pipe;
      },
      exec: async () => {
        if (this.fail) throw new Error('redis down');
        ops.forEach((o) => o());
      },
    };
    return pipe;
  }
  async scan(): Promise<[string, string[]]> {
    return ['0', [...this.hashes.keys()]];
  }
  async hgetall(key: string) {
    return Object.fromEntries(
      Object.entries(this.hashes.get(key) ?? {}).map(([k, v]) => [k, String(v)]),
    );
  }
}

describe('Sentry', () => {
  it('does nothing without a DSN', () => {
    expect(initSentry({ service: 'api' })).toBe(false);
    expect(sentryEnabled()).toBe(false);
  });

  it('scrubs credentials, bodies, queries, users and e-mail addresses from events', () => {
    const event = scrubEvent({
      type: undefined,
      message: 'login failed for ada@example.com',
      user: { id: '1', email: 'ada@example.com' },
      request: {
        url: 'https://api.example.com/api/v1/exports/abc/file?expires=1&signature=deadbeef',
        query_string: 'expires=1&signature=deadbeef',
        cookies: { jf_session: 'secret-token' },
        data: { password: 'hunter2hunter2' },
        headers: {
          cookie: 'jf_session=secret',
          authorization: 'Bearer x',
          'x-request-id': 'req-1',
          'user-agent': 'curl',
        },
      },
      exception: { values: [{ type: 'Error', value: 'cannot reach bob@corp.example' }] },
      extra: { apiKey: 'sk-123', note: 'mail carol@example.org', nested: { password: 'p' } },
    } as never) as Record<string, any>;
    const text = JSON.stringify(event);
    expect(text).not.toMatch(/secret|hunter2|deadbeef|sk-123|ada@|bob@|carol@|Bearer/);
    expect(event.request.url).toBe('https://api.example.com/api/v1/exports/abc/file');
    expect(event.request.headers).toEqual({ 'x-request-id': 'req-1', 'user-agent': 'curl' });
    expect(event.user).toBeUndefined();
    expect(event.extra.apiKey).toBe('[redacted]');
    expect(event.extra.note).toBe('mail [email]');
  });

  it('scrub is bounded and never throws on odd values', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => scrub(cyclic)).not.toThrow();
    expect(scrub(null)).toBeNull();
    expect(scrub(5)).toBe(5);
  });
});

describe('provider usage', () => {
  const day = new Date('2026-11-30T10:00:00Z');

  it('counts requests, errors, timeouts, rate limits and average latency per provider and day', async () => {
    const redis = new FakeRedis();
    const usage = new UsageRecorder(redis);
    await usage.record('Greenhouse', { outcome: 'ok', ms: 100 }, day);
    await usage.record('Greenhouse', { outcome: 'ok', ms: 300 }, day);
    await usage.record('Greenhouse', { outcome: 'timeout', ms: 1000 }, day);
    await usage.record('Greenhouse', { outcome: 'rate_limited', ms: 5 }, day);
    await usage.record(
      'brave-search',
      { outcome: 'error', ms: 50 },
      new Date(day.getTime() - 86_400_000),
    );

    const rows = await readUsage(redis, 7, day);
    expect(rows).toEqual([
      {
        provider: 'greenhouse',
        day: '2026-11-30',
        requests: 4,
        errors: 2,
        timeouts: 1,
        rateLimited: 1,
        avgMs: 351,
      },
      {
        provider: 'brave-search',
        day: '2026-11-29',
        requests: 1,
        errors: 1,
        timeouts: 0,
        rateLimited: 0,
        avgMs: 50,
      },
    ]);
    expect(await readUsage(redis, 1, day)).toHaveLength(1);
    expect([...redis.ttl.values()].every((s) => s === 35 * 86_400)).toBe(true);
  });

  it('never breaks the call it measures, and rethrows its error', async () => {
    const redis = new FakeRedis();
    const seen: string[] = [];
    const usage = new UsageRecorder(redis, (e) => seen.push(e.message));
    redis.fail = true;
    expect(await usage.track('p', async () => 42)).toBe(42);
    await expect(
      usage.track('p', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBeGreaterThan(0);
  });

  it('keeps provider ids to a safe key alphabet', () => {
    expect(usageKey('Evil:Name *', '2026-11-30')).toBe('jf:usage:evil_name__:2026-11-30');
  });
});

describe('correlation ids', () => {
  it('accepts only well-formed ids and redacts credentials from logs', () => {
    expect(sanitizeCorrelationId('abc-123_x.y')).toBe('abc-123_x.y');
    for (const bad of ['', 'a b', 'x'.repeat(65), '<script>', undefined, 5, 'a\nb']) {
      expect(sanitizeCorrelationId(bad)).toBeUndefined();
    }
    expect(LOG_REDACT_PATHS).toEqual(
      expect.arrayContaining(['req.headers.cookie', 'req.headers.authorization', '*.password']),
    );
  });
});
