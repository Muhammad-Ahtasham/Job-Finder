import type { Logger } from '@nestjs/common';
import type { Job, Worker } from 'bullmq';
import { captureError, sanitizeCorrelationId, type UsageOutcome } from '@jobfinder/observability';

/** The correlation id a producer put in the job (the request that caused it), if any. */
export const correlationOf = (job: Pick<Job, 'data'> | undefined): string | undefined =>
  sanitizeCorrelationId((job?.data as { correlationId?: unknown } | undefined)?.correlationId);

/**
 * Structured lifecycle logs and error reports for one queue consumer:
 *  - every start and failure is a JSON log line carrying queue, job id, attempt and the
 *    correlation id of the originating request;
 *  - a failure that has used up its retries (a dead letter) is logged at error level and sent
 *    to Sentry; a retryable one is only a warning;
 *  - stalled jobs (a worker died mid-job) are called out, because BullMQ re-runs them.
 */
export function observeWorker(worker: Worker, logger: Logger): void {
  worker.on('active', (job) => {
    logger.log(
      {
        queue: worker.name,
        jobId: job.id,
        attempt: job.attemptsMade + 1,
        correlationId: correlationOf(job),
      },
      'Job started',
    );
  });
  worker.on('failed', (job, error) => {
    const attempts = job?.opts.attempts ?? 1;
    const final = (job?.attemptsMade ?? attempts) >= attempts;
    const fields = {
      queue: worker.name,
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      attempts,
      deadLetter: final,
      correlationId: correlationOf(job),
    };
    if (final) {
      logger.error(fields, `Job failed permanently: ${error.message}`);
      captureError(error, { correlationId: fields.correlationId, tags: { queue: worker.name } });
    } else {
      logger.warn(fields, `Job failed, will retry: ${error.message}`);
    }
  });
  worker.on('stalled', (jobId) => {
    logger.warn(
      { queue: worker.name, jobId },
      'Job stalled (its worker stopped responding); it will be re-run',
    );
  });
}

/** Classifies an error for usage counters. */
export function usageOutcome(error: unknown): UsageOutcome {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === 'TIMEOUT') return 'timeout';
  if (code === 'RATE_LIMITED') return 'rate_limited';
  return 'error';
}
