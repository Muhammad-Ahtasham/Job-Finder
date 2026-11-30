import { Inject, Injectable, Logger } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import type Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';

/**
 * Rate-limit counters in Redis, so the limit holds across API replicas (an in-memory counter
 * gives every replica its own allowance). If Redis is unreachable the limiter degrades to a
 * per-process counter instead of failing requests: availability over strictness, but never open.
 */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly local = new ThrottlerStorageService();
  private warned = false;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly namespace = 'default',
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const counter = `jf:rl:${this.namespace}:${throttlerName}:${key}`;
    const blockKey = `${counter}:blocked`;
    try {
      const blockedFor = await this.redis.pttl(blockKey);
      if (blockedFor > 0) {
        return {
          totalHits: limit + 1,
          timeToExpire: Math.ceil(blockedFor / 1000),
          isBlocked: true,
          timeToBlockExpire: Math.ceil(blockedFor / 1000),
        };
      }
      const hits = await this.redis.incr(counter);
      if (hits === 1) await this.redis.pexpire(counter, ttl);
      const remaining = await this.redis.pttl(counter);
      if (hits > limit) {
        const block = blockDuration > 0 ? blockDuration : ttl;
        await this.redis.set(blockKey, '1', 'PX', block, 'NX');
        return {
          totalHits: hits,
          timeToExpire: Math.ceil(Math.max(remaining, 0) / 1000),
          isBlocked: true,
          timeToBlockExpire: Math.ceil(block / 1000),
        };
      }
      this.warned = false;
      return {
        totalHits: hits,
        timeToExpire: Math.ceil(Math.max(remaining, 0) / 1000),
        isBlocked: false,
        timeToBlockExpire: 0,
      };
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn(
          `Rate-limit store unavailable, counting per process: ${(error as Error).message}`,
        );
      }
      return this.local.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}
