import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { LoginRequest, MeResponse, RegisterRequest } from '@jobfinder/contracts';
import { AuditService } from '../audit/audit.service';
import { ENV, type Env } from '../config/env.token';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import type { AuthUser, RequestMeta } from './auth.types';
import { AccountLockedException, emailTag, LoginLimiter } from './login-limiter.service';
import { PasswordService } from './password.service';
import { SessionService, type IssuedToken } from './session.service';

export interface AuthResult {
  me: MeResponse;
  session: IssuedToken;
}

const INVALID_CREDENTIALS = 'Invalid email or password';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly workspaces: WorkspacesService,
    private readonly limiter: LoginLimiter,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async register(input: RegisterRequest, meta: RequestMeta): Promise<AuthResult> {
    if (!this.env.REGISTRATION_ENABLED) {
      await this.audit.record({
        action: 'auth.register',
        outcome: 'DENIED',
        metadata: { reason: 'registration closed' },
      });
      throw new ForbiddenException('Registration is closed');
    }
    const passwordHash = await this.passwords.hash(input.password);

    let user: AuthUser;
    try {
      user = await this.prisma.client.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: { email: input.email, name: input.name, passwordHash },
        });
        await this.workspaces.createPersonalWorkspace(tx, created);
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        await this.audit.record({
          action: 'auth.register',
          outcome: 'FAILURE',
          metadata: { reason: 'email taken', email: emailTag(input.email) },
        });
        throw new ConflictException('Email is already registered');
      }
      throw error;
    }

    const session = await this.sessions.create(user.id, meta);
    this.logger.log({ userId: user.id }, 'User registered');
    await this.audit.record({ action: 'auth.register', userId: user.id });
    return { me: await this.buildMe(user), session };
  }

  async login(input: LoginRequest, meta: RequestMeta, previousToken?: string): Promise<AuthResult> {
    try {
      await this.limiter.assertAllowed(input.email);
    } catch (error) {
      if (error instanceof AccountLockedException) {
        await this.audit.record({
          action: 'auth.login',
          outcome: 'DENIED',
          metadata: { reason: 'account locked', email: emailTag(input.email) },
        });
      }
      throw error;
    }

    const user = await this.prisma.client.user.findUnique({ where: { email: input.email } });

    // Unknown account and wrong password are indistinguishable to the caller (same message,
    // same work, same counter); only the audit trail tells them apart.
    if (!user || !(await this.passwords.verify(user.passwordHash, input.password))) {
      if (!user) await this.passwords.verifyAgainstDummy(input.password);
      await this.limiter.recordFailure(input.email);
      await this.audit.record({
        action: 'auth.login',
        outcome: 'FAILURE',
        userId: user?.id,
        metadata: { email: emailTag(input.email), knownAccount: !!user },
      });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    await this.limiter.clear(input.email);

    if (this.passwords.needsRehash(user.passwordHash)) {
      const passwordHash = await this.passwords.hash(input.password);
      await this.prisma.client.user.update({ where: { id: user.id }, data: { passwordHash } });
    }

    // Always issue a fresh session on login (prevents session fixation) and retire
    // whichever session the browser was presenting.
    if (previousToken) await this.sessions.revokeByToken(previousToken);
    const session = await this.sessions.create(user.id, meta);
    this.logger.log({ userId: user.id }, 'User logged in');
    await this.audit.record({ action: 'auth.login', userId: user.id });
    return { me: await this.buildMe(user), session };
  }

  /** Idempotent: unknown / already-revoked tokens are fine. */
  async logout(token: string | undefined): Promise<void> {
    if (token) {
      await this.sessions.revokeByToken(token);
      await this.audit.record({ action: 'auth.logout' });
    }
  }

  async me(user: AuthUser): Promise<MeResponse> {
    return this.buildMe(user);
  }

  private async buildMe(user: AuthUser): Promise<MeResponse> {
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString(),
      },
      workspaces: await this.workspaces.listForUser(user.id),
    };
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
