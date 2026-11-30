import { Global, Inject, Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { createPrismaClient, type PrismaClient } from '@jobfinder/database';
import { loadWorkerEnv } from '@jobfinder/config';
import { UsageRecorder } from '@jobfinder/observability';
import Redis from 'ioredis';
import { ENV, type Env } from './config/env.token';

export const REDIS = Symbol('WORKER_REDIS');
export const PRISMA = Symbol('WORKER_PRISMA');
/** Counts provider calls, failures and latency (see /api/v1/ops/usage). */
export const USAGE = Symbol('WORKER_USAGE');

@Injectable()
class InfrastructureLifecycle implements OnApplicationShutdown {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.prisma.$disconnect();
    this.redis.disconnect();
  }
}

/** Validated env + the shared Redis and Prisma connections for worker processors. */
@Global()
@Module({
  providers: [
    { provide: ENV, useFactory: () => loadWorkerEnv() },
    {
      provide: REDIS,
      inject: [ENV],
      useFactory: (env: Env) => {
        const logger = new Logger('Redis');
        // BullMQ workers require maxRetriesPerRequest: null (blocking commands).
        const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
        redis.on('error', (error) => logger.warn(`Redis error: ${error.message}`));
        redis.on('ready', () => logger.log('Redis connection ready'));
        return redis;
      },
    },
    {
      provide: PRISMA,
      inject: [ENV],
      useFactory: (env: Env) => createPrismaClient(env.DATABASE_URL),
    },
    {
      provide: USAGE,
      inject: [REDIS],
      useFactory: (redis: Redis) =>
        new UsageRecorder(redis as never, (error) =>
          new Logger('Usage').warn(`Usage tracking failed: ${error.message}`),
        ),
    },
    InfrastructureLifecycle,
  ],
  exports: [ENV, REDIS, PRISMA, USAGE],
})
export class InfrastructureModule {}
