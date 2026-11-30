import { Module } from '@nestjs/common';
import { AnthropicAiProvider, JobAi } from '@jobfinder/intelligence';
import type { UsageRecorder } from '@jobfinder/observability';
import { ENV, type Env } from '../config/env.token';
import { USAGE } from '../infrastructure.module';
import { TrackedAiProvider } from '../observability/tracked-ai';
import { IntelligenceService } from './intelligence.service';
import { JOB_AI } from './intelligence.tokens';
import { JobAnalyzer } from './job-analyzer';
import { MatchProcessor } from './match-processor';
import { MatchQueueService } from './match-queue.service';
import { StatusSweeper } from './status-sweeper';

@Module({
  providers: [
    {
      provide: JOB_AI,
      inject: [ENV, USAGE],
      // No key (or disabled): analysis and matching run on deterministic rules alone.
      useFactory: (env: Env, usage: UsageRecorder) =>
        env.ANTHROPIC_API_KEY && env.INTELLIGENCE_AI_ENABLED
          ? new JobAi(
              new TrackedAiProvider(
                new AnthropicAiProvider({
                  apiKey: env.ANTHROPIC_API_KEY,
                  model: env.INTELLIGENCE_AI_MODEL,
                }),
                usage,
              ),
            )
          : null,
    },
    StatusSweeper,
    JobAnalyzer,
    MatchProcessor,
    MatchQueueService,
    IntelligenceService,
  ],
  exports: [IntelligenceService, JobAnalyzer, MatchProcessor, MatchQueueService, StatusSweeper],
})
export class IntelligenceModule {}
