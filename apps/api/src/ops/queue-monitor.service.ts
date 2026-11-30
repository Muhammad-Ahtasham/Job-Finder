import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import IORedis from 'ioredis';
import { QUEUES } from '@jobfinder/contracts';
import { readUsage, scrub, type ProviderUsage } from '@jobfinder/observability';
import { ENV, type Env } from '../config/env.token';
import { REDIS } from '../redis/redis.module';

export interface QueueReport {
  name: string;
  counts: Record<string, number>;
  /** How long the oldest waiting job has been waiting: a growing number means no consumer. */
  oldestWaitingMs: number | null;
  /** The most recent jobs that exhausted their retries (the dead letters). */
  deadLetters: {
    id: string;
    name: string;
    attemptsMade: number;
    failedReason: string;
    failedAt: string | null;
  }[];
}

const COUNT_TYPES = ['waiting', 'active', 'delayed', 'failed', 'completed'] as const;

/**
 * Read-only view of every BullMQ queue. BullMQ keeps jobs that failed after all their attempts in
 * the queue's `failed` set (retained for days by every producer), which is the dead-letter queue:
 * nothing is silently dropped, and this is where an operator sees what died and why.
 */
@Injectable()
export class QueueMonitorService implements OnApplicationShutdown {
  private readonly queues = new Map<string, Queue>();
  private connection?: IORedis;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private queue(name: string): Queue {
    this.connection ??= new IORedis(this.env.REDIS_URL, { maxRetriesPerRequest: null });
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.connection });
      this.queues.set(name, queue);
    }
    return queue;
  }

  /** The fixed queues plus one per discovery provider (`discovery.<id>`, found in Redis). */
  private async names(): Promise<string[]> {
    const names = new Set<string>(Object.values(QUEUES));
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(
        cursor,
        'MATCH',
        'bull:discovery.*:meta',
        'COUNT',
        200,
      );
      cursor = next;
      for (const key of keys) names.add(key.slice('bull:'.length, -':meta'.length));
    } while (cursor !== '0' && names.size < 200);
    return [...names].sort();
  }

  async report(failedSample = 10): Promise<QueueReport[]> {
    const out: QueueReport[] = [];
    for (const name of await this.names()) {
      const queue = this.queue(name);
      const [counts, waiting, failed] = await Promise.all([
        queue.getJobCounts(...COUNT_TYPES),
        queue.getWaiting(0, 0),
        queue.getJobs(['failed'], 0, failedSample - 1, false), // newest first
      ]);
      out.push({
        name,
        counts,
        oldestWaitingMs: waiting[0]?.timestamp ? Date.now() - waiting[0].timestamp : null,
        deadLetters: failed.map((job) => ({
          id: String(job.id),
          name: job.name,
          attemptsMade: job.attemptsMade,
          // Reasons can quote scraped content: bounded and stripped of addresses.
          failedReason: String(scrub(String(job.failedReason ?? ''))).slice(0, 240),
          failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
        })),
      });
    }
    return out;
  }

  usage(days: number): Promise<ProviderUsage[]> {
    return readUsage(this.redis as never, days);
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.connection?.disconnect();
  }
}
