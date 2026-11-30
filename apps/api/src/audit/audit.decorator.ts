import { SetMetadata } from '@nestjs/common';

export const AUDIT_KEY = 'audit';

export interface AuditOptions {
  action: string;
  targetType: string;
  /** Route parameter holding the target id (default: the `id` field of the response, else `id`). */
  param?: string;
}

/**
 * Marks a route whose SUCCESSFUL use is recorded in the audit trail (who, what, from where, in
 * which workspace, with which request id). Refusals are recorded by the guards.
 */
export const Audited = (action: string, targetType: string, param?: string) =>
  SetMetadata(AUDIT_KEY, { action, targetType, param } satisfies AuditOptions);
