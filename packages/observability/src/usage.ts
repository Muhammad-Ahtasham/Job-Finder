/**
 * Provider usage tracking: how often each external provider (search, ATS, AI, websites) is
 * called, how often it fails, and how long it takes. Counters live in Redis, one hash per
 * provider per UTC day, and expire after 35 days — cheap, cross-process, and nothing here can
 * affect a request (recording never throws).
 */
export interface RedisLike {
  multi(): {
    hincrby(key: string, field: string, increment: number): unknown;
    expire(key: string, seconds: number): unknown;
    exec(): Promise<unknown>;
  };
  scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
  hgetall(key: string): Promise<Record<string, string>>;
}

export type UsageOutcome = 'ok' | 'error' | 'timeout' | 'rate_limited';

export interface UsageSample {
  outcome: UsageOutcome;
  /** Wall-clock milliseconds of the call. */
  ms: number;
}

const PREFIX = 'jf:usage:';
const TTL_SECONDS = 35 * 86_400;
/** Provider ids become Redis keys: keep them to a safe, bounded alphabet. */
const SAFE = /[^a-z0-9._-]/g;

export const usageKey = (provider: string, day: string) =>
  `${PREFIX}${provider.toLowerCase().replace(SAFE, '_').slice(0, 60)}:${day}`;

export const utcDay = (date = new Date()) => date.toISOString().slice(0, 10);

export class UsageRecorder {
  constructor(
    private readonly redis: RedisLike,
    private readonly onError: (error: Error) => void = () => undefined,
  ) {}

  /** Never throws: tracking must not break the call it describes. */
  async record(provider: string, sample: UsageSample, now = new Date()): Promise<void> {
    try {
      const key = usageKey(provider, utcDay(now));
      const pipe = this.redis.multi();
      pipe.hincrby(key, 'requests', 1);
      pipe.hincrby(key, 'ms_total', Math.max(0, Math.round(sample.ms)));
      if (sample.outcome !== 'ok') pipe.hincrby(key, 'errors', 1);
      if (sample.outcome === 'timeout') pipe.hincrby(key, 'timeouts', 1);
      if (sample.outcome === 'rate_limited') pipe.hincrby(key, 'rate_limited', 1);
      pipe.expire(key, TTL_SECONDS);
      await pipe.exec();
    } catch (error) {
      this.onError(error as Error);
    }
  }

  /** Runs `call`, records its outcome and duration, and returns/throws exactly what it did. */
  async track<T>(
    provider: string,
    call: () => Promise<T>,
    classify?: (error: unknown) => UsageOutcome,
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await call();
      void this.record(provider, { outcome: 'ok', ms: Date.now() - started });
      return result;
    } catch (error) {
      void this.record(provider, {
        outcome: classify?.(error) ?? 'error',
        ms: Date.now() - started,
      });
      throw error;
    }
  }
}

export interface ProviderUsage {
  provider: string;
  day: string;
  requests: number;
  errors: number;
  timeouts: number;
  rateLimited: number;
  avgMs: number;
}

/** Usage of every provider for the last `days` days (newest first). */
export async function readUsage(
  redis: RedisLike,
  days: number,
  now = new Date(),
): Promise<ProviderUsage[]> {
  const wanted = new Set<string>();
  for (let i = 0; i < days; i += 1) wanted.add(utcDay(new Date(now.getTime() - i * 86_400_000)));
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `${PREFIX}*`, 'COUNT', 200);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0' && keys.length < 5000);

  const out: ProviderUsage[] = [];
  for (const key of keys) {
    const rest = key.slice(PREFIX.length);
    const split = rest.lastIndexOf(':');
    const provider = rest.slice(0, split);
    const day = rest.slice(split + 1);
    if (!wanted.has(day)) continue;
    const h = await redis.hgetall(key);
    const requests = Number(h.requests ?? 0);
    out.push({
      provider,
      day,
      requests,
      errors: Number(h.errors ?? 0),
      timeouts: Number(h.timeouts ?? 0),
      rateLimited: Number(h.rate_limited ?? 0),
      avgMs: requests > 0 ? Math.round(Number(h.ms_total ?? 0) / requests) : 0,
    });
  }
  return out.sort((a, b) =>
    a.day === b.day ? a.provider.localeCompare(b.provider) : a.day < b.day ? 1 : -1,
  );
}
