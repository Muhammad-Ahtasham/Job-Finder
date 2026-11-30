import { UsageRecorder } from '@jobfinder/observability';
import type { AiProvider, AiRequest } from '@jobfinder/intelligence';
import { usageOutcome } from './observe-worker';

/** Wraps an AI provider so every call is counted (requests, errors, timeouts, latency). */
export class TrackedAiProvider implements AiProvider {
  constructor(
    private readonly inner: AiProvider,
    private readonly usage: UsageRecorder,
  ) {}

  get id() {
    return this.inner.id;
  }
  get model() {
    return this.inner.model;
  }

  complete(request: AiRequest): Promise<unknown> {
    return this.usage.track(
      `ai.${this.inner.id}`,
      () => this.inner.complete(request),
      usageOutcome,
    );
  }
}
