import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { createPrismaClient, type PrismaClient } from '@jobfinder/database';
import { FsObjectStorage, type ObjectStorage } from '@jobfinder/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENV, type Env } from '../src/config/env.token';
import { ExportProcessor } from '../src/exports/export-processor';
import { ExportQueueService } from '../src/exports/export-queue.service';
import { ExportsModule } from '../src/exports/exports.module';
import { OBJECT_STORAGE } from '../src/exports/exports.tokens';
import { InfrastructureModule, PRISMA } from '../src/infrastructure.module';
import { createCompany, createWorkspace } from './enrichment-helpers';

/** The real processor, but it can fail on demand and be slow, to exercise the queue around it. */
class ScriptedProcessor extends ExportProcessor {
  failures = 0;
  delayMs = 0;
  calls = 0;
  started = false;

  override async process(exportId: string): Promise<void> {
    this.calls += 1;
    this.started = true;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('disk hiccup');
    }
    return super.process(exportId);
  }
}

let dir: string;
let storage: ObjectStorage;
let redis: Redis;

async function boot() {
  const moduleRef = await Test.createTestingModule({
    imports: [InfrastructureModule, ExportsModule],
  })
    .overrideProvider(OBJECT_STORAGE)
    .useValue(storage)
    .overrideProvider(ExportProcessor)
    .useFactory({
      factory: (prisma: PrismaClient, env: Env, store: ObjectStorage) =>
        new ScriptedProcessor(prisma, env, store),
      inject: [PRISMA, ENV, OBJECT_STORAGE],
    })
    .compile();
  await moduleRef.init();
  return {
    moduleRef,
    prisma: moduleRef.get<PrismaClient>(PRISMA),
    processor: moduleRef.get(ExportProcessor) as ScriptedProcessor,
    queue: moduleRef.get(ExportQueueService),
  };
}

async function newExport(prisma: PrismaClient) {
  const fx = await createWorkspace(prisma);
  await createCompany(prisma, fx.workspaceId, {}, 'Reliability Co');
  return prisma.export.create({
    data: {
      workspaceId: fx.workspaceId,
      requestedById: fx.userId,
      type: 'COMPANIES',
      format: 'CSV',
      scope: 'ALL',
    },
  });
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jf-worker-reliability-'));
  storage = new FsObjectStorage(dir);
  redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
});
afterAll(async () => {
  redis.disconnect();
  await rm(dir, { recursive: true, force: true });
});

describe('queue retries', () => {
  it('retries a transient failure with backoff and finishes the work exactly once', async () => {
    const { moduleRef, prisma, processor, queue } = await boot();
    try {
      processor.failures = 2;
      const row = await newExport(prisma);
      expect(await queue.ensureJob(row.id)).toBe('added');
      const done = await until(
        () => prisma.export.findUniqueOrThrow({ where: { id: row.id } }),
        (e) => e.status === 'COMPLETED',
      );
      expect(done).toMatchObject({ status: 'COMPLETED', errorCode: null, rowCount: 1 });
      expect(processor.calls).toBe(3); // two failures, then success
      expect(done.attempts).toBe(1); // the work itself ran once
      expect(done.storageKey).toBeTruthy();
    } finally {
      await moduleRef.close();
    }
  });

  it('ends in FAILED and a dead letter when every attempt fails, and says why', async () => {
    const { moduleRef, prisma, processor, queue } = await boot();
    const inspector = new Queue('exports', { connection: redis.duplicate() });
    try {
      processor.failures = 99;
      const row = await newExport(prisma);
      await queue.ensureJob(row.id);
      const failed = await until(
        () => prisma.export.findUniqueOrThrow({ where: { id: row.id } }),
        (e) => e.status === 'FAILED',
      );
      expect(failed).toMatchObject({ status: 'FAILED', errorCode: 'EXPORT_FAILED' });
      expect(failed.errorMessage).toMatch(/disk hiccup/);
      expect(failed.storageKey).toBeNull();
      expect(processor.calls).toBe(3); // EXPORT_MAX_ATTEMPTS

      // the job is kept in the queue's failed set (the dead-letter queue), not silently dropped
      const letter = await until(
        () => inspector.getJob(`export-${row.id}`),
        (j) => !!j && j.attemptsMade >= 3,
      );
      expect(letter?.attemptsMade).toBe(3);
      expect(await letter?.getState()).toBe('failed');
      expect(letter?.failedReason).toMatch(/disk hiccup/);
    } finally {
      await inspector.close();
      await moduleRef.close();
    }
  });

  it('shows a retry in progress as QUEUED + RETRYING, never as a stale RUNNING', async () => {
    const { moduleRef, prisma, processor } = await boot();
    try {
      const row = await newExport(prisma);
      await prisma.export.update({ where: { id: row.id }, data: { status: 'RUNNING' } });
      await processor.markRetrying(row.id, new Error('transient'));
      expect(await prisma.export.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        status: 'QUEUED',
        errorCode: 'RETRYING',
      });
    } finally {
      await moduleRef.close();
    }
  });
});

describe('idempotency', () => {
  it('enqueueing the same export twice queues one job, and a finished export is never redone', async () => {
    const { moduleRef, prisma, processor, queue } = await boot();
    try {
      processor.delayMs = 400;
      const row = await newExport(prisma);
      expect(await queue.ensureJob(row.id)).toBe('added');
      expect(await queue.ensureJob(row.id)).toBe('exists');
      const done = await until(
        () => prisma.export.findUniqueOrThrow({ where: { id: row.id } }),
        (e) => e.status === 'COMPLETED',
      );
      expect(done.status).toBe('COMPLETED');

      // Redelivery after completion (a reconciler race, a manual re-add): a no-op.
      processor.delayMs = 0;
      const before = { rows: done.rowCount, key: done.storageKey, checksum: done.checksum };
      await queue.ensureJob(row.id);
      await new Promise((r) => setTimeout(r, 800));
      const after = await prisma.export.findUniqueOrThrow({ where: { id: row.id } });
      expect(after.attempts).toBe(1);
      expect({ rows: after.rowCount, key: after.storageKey, checksum: after.checksum }).toEqual(
        before,
      );
    } finally {
      await moduleRef.close();
    }
  });
});

describe('worker shutdown', () => {
  it('lets the job that is running finish before the process exits', async () => {
    const { moduleRef, prisma, processor, queue } = await boot();
    const verify = createPrismaClient(process.env.DATABASE_URL!);
    try {
      processor.delayMs = 700;
      const row = await newExport(prisma);
      await queue.ensureJob(row.id);
      await until(async () => processor.started, Boolean);
      expect((await verify.export.findUniqueOrThrow({ where: { id: row.id } })).status).not.toBe(
        'COMPLETED',
      );

      // SIGTERM → Nest closes the application: the BullMQ worker drains before connections close.
      await moduleRef.close();

      const finished = await verify.export.findUniqueOrThrow({ where: { id: row.id } });
      expect(finished).toMatchObject({ status: 'COMPLETED', rowCount: 1 });
    } finally {
      await verify.$disconnect();
    }
  });
});
