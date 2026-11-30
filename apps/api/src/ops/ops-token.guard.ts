import { timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { ENV, type Env } from '../config/env.token';

/**
 * Guards the operations endpoints with one bearer token (OPS_TOKEN). They show data across ALL
 * workspaces (queue depth, failures, provider usage), so they are not user-facing: without a
 * token configured they do not exist (404), and a wrong token is a plain 401.
 */
@Injectable()
export class OpsTokenGuard implements CanActivate {
  constructor(@Inject(ENV) private readonly env: Env) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.env.OPS_TOKEN;
    if (!expected) throw new NotFoundException();
    const header = context.switchToHttp().getRequest<Request>().headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Invalid operations token');
    }
    return true;
  }
}
