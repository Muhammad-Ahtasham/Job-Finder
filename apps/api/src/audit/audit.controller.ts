import { Controller, Get, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  auditListQuerySchema,
  auditListResponseSchema,
  type AuditListResponse,
} from '@jobfinder/contracts';
import type { z } from 'zod';
import { openApiSchema } from '../common/openapi';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentWorkspace, RequireRole, WorkspaceScoped } from '../workspaces/workspace.decorators';
import type { WorkspaceContext } from '../workspaces/workspace.types';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('audit')
@ApiCookieAuth()
@WorkspaceScoped()
@Controller({ path: 'audit-events', version: '1' })
export class AuditController {
  constructor(private readonly prisma: PrismaService) {}

  /** Admins and owners see their own workspace's trail, newest first. */
  @Get()
  @RequireRole('ADMIN')
  @ApiOkResponse({ schema: openApiSchema(auditListResponseSchema) })
  async list(
    @CurrentWorkspace() workspace: WorkspaceContext,
    @Query(new ZodValidationPipe(auditListQuerySchema)) query: z.infer<typeof auditListQuerySchema>,
  ): Promise<AuditListResponse> {
    const rows = await this.prisma.client.auditEvent.findMany({
      where: {
        workspaceId: workspace.id,
        ...(query.action ? { action: query.action } : {}),
        ...(query.outcome ? { outcome: query.outcome } : {}),
        ...(query.userId ? { userId: query.userId } : {}),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    return {
      items: page.map((e) => ({
        id: e.id,
        action: e.action,
        outcome: e.outcome,
        userId: e.userId,
        targetType: e.targetType,
        targetId: e.targetId,
        ip: e.ip,
        requestId: e.requestId,
        metadata:
          e.metadata && typeof e.metadata === 'object' && !Array.isArray(e.metadata)
            ? (e.metadata as Record<string, unknown>)
            : {},
        createdAt: e.createdAt.toISOString(),
      })),
      nextCursor: rows.length > query.limit ? page[page.length - 1]!.id : null,
    };
  }
}
