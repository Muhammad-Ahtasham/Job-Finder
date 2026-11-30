import { Module } from '@nestjs/common';
import { OpsController } from './ops.controller';
import { OpsTokenGuard } from './ops-token.guard';
import { QueueMonitorService } from './queue-monitor.service';

@Module({ controllers: [OpsController], providers: [QueueMonitorService, OpsTokenGuard] })
export class OpsModule {}
