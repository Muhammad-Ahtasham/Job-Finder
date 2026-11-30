import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { ENV, type Env } from '../config/env.token';
import { REDIS } from '../redis/redis.module';

/** 429 for a locked account; the exception filter turns `retryAfterSeconds` into Retry-After. */
export class AccountLockedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Too many failed sign-in attempts. Try again later.',
      },
      429,
    );
  }
}

/** A short, non-reversible tag of an e-mail, for counters and audit metadata (never the address). */
export const emailTag = (email: string): string =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);

/**
 * Per-ACCOUNT brute-force protection, on top of the per-IP rate limit: an attacker rotating IP
 * addresses still shares one counter per target account. After N failures the account refuses
 * sign-in (even with the right password) for a while, answering 429 with Retry-After.
 *
 * Trade-off, accepted and documented: someone can lock a known address out for the lockout
 * period. The window is short and does not reveal whether the account exists (unknown
 * addresses are counted too).
 */
@Injectable()
export class LoginLimiter {
  private readonly logger = new Logger(LoginLimiter.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private key(email: string) {
    return `jf:login-fail:${emailTag(email)}`;
  }

  /** Throws 429 when the account is locked. Fails open if Redis is down (logged). */
  async assertAllowed(email: string): Promise<void> {
    try {
      const failures = Number((await this.redis.get(this.key(email))) ?? 0);
      if (failures >= this.env.LOGIN_MAX_FAILURES_PER_ACCOUNT) {
        const retryAfter = Math.max(1, await this.redis.ttl(this.key(email)));
        throw new AccountLockedException(retryAfter);
      }
    } catch (error) {
      if (error instanceof AccountLockedException) throw error;
      this.logger.warn(`Login limiter unavailable: ${(error as Error).message}`);
    }
  }

  async recordFailure(email: string): Promise<void> {
    try {
      const key = this.key(email);
      const failures = await this.redis.incr(key);
      if (failures === 1) await this.redis.expire(key, this.env.LOGIN_LOCKOUT_MINUTES * 60);
    } catch (error) {
      this.logger.warn(`Login limiter unavailable: ${(error as Error).message}`);
    }
  }

  async clear(email: string): Promise<void> {
    try {
      await this.redis.del(this.key(email));
    } catch {
      /* the counter expires on its own */
    }
  }
}
