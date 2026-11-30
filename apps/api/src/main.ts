import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { loadApiEnv } from '@jobfinder/config';
import { captureError, flushSentry, initSentry } from '@jobfinder/observability';
import { ENV, type Env } from './config/env.token';

async function bootstrap(): Promise<void> {
  // Validated here too, so a bad configuration stops the process before anything else starts.
  const config = loadApiEnv();
  initSentry({
    dsn: config.SENTRY_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? config.NODE_ENV,
    release: config.SERVICE_VERSION,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    service: 'api',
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

  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  configureApp(app);

  const env = app.get<Env>(ENV);
  await app.listen(env.API_PORT, env.API_HOST);
  app.get(Logger).log(`API listening on http://${env.API_HOST}:${env.API_PORT}`, 'Bootstrap');
}

bootstrap().catch((error: unknown) => {
  // Env validation errors land here with a readable list of problems.
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
