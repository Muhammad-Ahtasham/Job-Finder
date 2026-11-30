import { z } from 'zod';

export const auditOutcomeSchema = z.enum(['SUCCESS', 'DENIED', 'FAILURE']);

export const auditEventSchema = z.object({
  id: z.string(),
  action: z.string(),
  outcome: auditOutcomeSchema,
  userId: z.string().nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  ip: z.string().nullable(),
  requestId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type AuditEventItem = z.infer<typeof auditEventSchema>;

export const auditListQuerySchema = z.object({
  action: z.string().trim().min(1).max(80).optional(),
  outcome: auditOutcomeSchema.optional(),
  userId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().uuid().optional(),
});
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

export const auditListResponseSchema = z.object({
  items: z.array(auditEventSchema),
  nextCursor: z.string().nullable(),
});
export type AuditListResponse = z.infer<typeof auditListResponseSchema>;
