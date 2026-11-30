import { AsyncLocalStorage } from 'node:async_hooks';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';

export interface RequestStore {
  requestId?: string;
  ip?: string;
  userAgent?: string;
  userId?: string;
  workspaceId?: string;
}

const storage = new AsyncLocalStorage<RequestStore>();

/** The current request's identity, or undefined outside a request (workers, startup). */
export const currentRequest = (): RequestStore | undefined => storage.getStore();
export const currentRequestId = (): string | undefined => storage.getStore()?.requestId;

export function storeFromRequest(request: Request): RequestStore {
  const id = (request as { id?: unknown }).id;
  return {
    requestId: typeof id === 'string' || typeof id === 'number' ? String(id) : undefined,
    ip: request.ip,
    userAgent: request.headers['user-agent']?.slice(0, 512),
    userId: request.auth?.user.id,
    workspaceId: request.workspace?.id,
  };
}

/**
 * Makes the request's id, address, user and workspace available to everything the handler
 * calls — audit events and queue producers — without threading the request through services.
 * Runs after the guards, so the user and workspace are already resolved.
 */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<Request>();
    const store = storeFromRequest(request);
    return new Observable((subscriber) => {
      storage.run(store, () => next.handle().subscribe(subscriber));
    });
  }
}
