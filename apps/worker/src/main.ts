import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { loadWorkerEnv } from '@jobfinder/config';
import { captureError, flushSentry, initSentry } from '@jobfinder/observability';
import { WorkerModule } from './worker.module';

/** Standalone application context: no HTTP server, only queue consumers. */
async function bootstrap(): Promise<void> {
  const config = loadWorkerEnv();
  initSentry({
    dsn: config.SENTRY_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? config.NODE_ENV,
    release: config.SERVICE_VERSION,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    service: 'worker',
  });
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection', reason);
    captureError(reason, { tags: { kind: 'unhandledRejection' } });
  });
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception', error);
    captureError(error, { tags: { kind: 'uncaughtException' } });
    void flushSentry().finally(() => process.exit(1));
  });
  // Reports still queued when a graceful shutdown completes are sent before the process ends.
  process.once('beforeExit', () => void flushSentry());

  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks(); // SIGTERM/SIGINT → drain BullMQ workers, close connections
  app.get(Logger).log('Worker started', 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
