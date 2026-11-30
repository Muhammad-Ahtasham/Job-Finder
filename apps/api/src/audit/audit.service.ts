import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@jobfinder/database';
import type { Request } from 'express';
import { currentRequest, storeFromRequest, type RequestStore } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditInput {
  /** Dotted name, e.g. `auth.login`, `workspace.access`, `export.create`. */
  action: string;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILURE';
  workspaceId?: string | null;
  userId?: string | null;
  targetType?: string;
  targetId?: string;
  /** Small, non-secret facts. Never put passwords, tokens or full e-mail addresses here. */
  metadata?: Record<string, string | number | boolean | null>;
}

const MAX_METADATA_BYTES = 2048;

/**
 * Writes the audit trail. Recording can never fail a request: an error is logged and swallowed,
 * because losing a log line is better than refusing a sign-in. Everything it stores is plain,
 * non-secret and bounded.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Inside a request handler: address, user, workspace and request id come from the context. */
  record(input: AuditInput): Promise<void> {
    return this.write(input, currentRequest());
  }

  /** Where the request context does not exist yet (guards run before it is set up). */
  recordForRequest(request: Request, input: AuditInput): Promise<void> {
    return this.write(input, storeFromRequest(request));
  }

  private async write(input: AuditInput, store: RequestStore | undefined): Promise<void> {
    try {
      let metadata: Prisma.InputJsonValue = input.metadata ?? {};
      if (JSON.stringify(metadata).length > MAX_METADATA_BYTES) metadata = { truncated: true };
      await this.prisma.client.auditEvent.create({
        data: {
          action: input.action.slice(0, 80),
          outcome: input.outcome ?? 'SUCCESS',
          workspaceId: input.workspaceId ?? store?.workspaceId ?? null,
          userId: input.userId ?? store?.userId ?? null,
          targetType: input.targetType?.slice(0, 40) ?? null,
          targetId: input.targetId?.slice(0, 64) ?? null,
          ip: store?.ip?.slice(0, 64) ?? null,
          userAgent: store?.userAgent ?? null,
          requestId: store?.requestId?.slice(0, 64) ?? null,
          metadata,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not record audit event ${input.action}: ${(error as Error).message}`);
    }
  }
}
