import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import { Public } from '../auth/decorators';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { OpsTokenGuard } from './ops-token.guard';
import { QueueMonitorService } from './queue-monitor.service';

const usageQuery = z.object({ days: z.coerce.number().int().min(1).max(31).default(7) });

/** Operations endpoints: bearer OPS_TOKEN, not part of the user API (hidden from Swagger). */
@ApiExcludeController()
@ApiBearerAuth()
@Public()
@UseGuards(OpsTokenGuard)
@Controller({ path: 'ops', version: '1' })
export class OpsController {
  constructor(private readonly monitor: QueueMonitorService) {}

  /** Queue depth, active/failed counts, oldest waiting job and the dead letters of every queue. */
  @Get('queues')
  async queues() {
    return { queues: await this.monitor.report() };
  }

  /** Provider usage: requests, errors, timeouts, rate limits and latency per provider and day. */
  @Get('usage')
  async usage(@Query(new ZodValidationPipe(usageQuery)) query: z.infer<typeof usageQuery>) {
    return { usage: await this.monitor.usage(query.days) };
  }
}
