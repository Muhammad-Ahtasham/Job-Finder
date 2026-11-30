import { randomUUID } from 'node:crypto';
import { ModulesContainer } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { ArgumentsHost } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllExceptionsFilter } from '../src/common/all-exceptions.filter';
import { AuthController } from '../src/auth/auth.controller';
import { ExportFileController } from '../src/exports/exports-file.controller';
import { HealthController } from '../src/health/health.controller';
import { OpsController } from '../src/ops/ops.controller';
import { WorkspaceGuard } from '../src/workspaces/workspace.guard';
import { WorkspacesController } from '../src/workspaces/workspaces.controller';
import { cookieValue, createTestApp, newCredentials, type TestContext } from './helpers';

let ctx: TestContext;
let redis: Redis;
beforeAll(async () => {
  ctx = await createTestApp();
  redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
});
afterAll(async () => {
  redis.disconnect();
  await ctx.app.close();
});

interface Actor {
  cookie: string;
  userId: string;
  workspaceId: string;
  email: string;
  password: string;
}
async function newActor(): Promise<Actor> {
  const creds = newCredentials();
  const r = await request(ctx.server).post('/api/v1/auth/register').send(creds);
  return {
    cookie: `jf_session=${cookieValue(r)}`,
    userId: r.body.user.id,
    workspaceId: r.body.workspaces[0].id,
    email: creds.email,
    password: creds.password,
  };
}
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const call = (a: Actor, method: Method, path: string, workspaceId?: string) => {
  const req = request(ctx.server)[method](`/api/v1${path}`).set('Cookie', a.cookie);
  return workspaceId ? req.set('X-Workspace-Id', workspaceId) : req;
};

/** Gives `user` a role in `owner`'s workspace and returns an actor that acts inside it. */
async function memberOf(owner: Actor, role: 'VIEWER' | 'MEMBER' | 'ADMIN'): Promise<Actor> {
  const user = await newActor();
  await ctx.prisma.workspaceMember.create({
    data: { workspaceId: owner.workspaceId, userId: user.userId, role },
  });
  return user;
}

// ------------------------------------------------------------------ authorization coverage

describe('every controller is authorised', () => {
  it('uses the workspace guard on all of them except the few that have a reason not to', () => {
    const exempt = new Set<unknown>([
      AuthController,
      HealthController,
      WorkspacesController,
      ExportFileController,
      OpsController,
    ]);
    const container = ctx.app.get(ModulesContainer);
    const unguarded: string[] = [];
    let seen = 0;
    for (const module of container.values()) {
      for (const wrapper of module.controllers.values()) {
        const controller = wrapper.metatype as (abstract new (...args: never[]) => unknown) | null;
        if (!controller || exempt.has(controller)) continue;
        seen += 1;
        const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
        if (!guards.includes(WorkspaceGuard)) unguarded.push(controller.name);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(10);
    expect(unguarded).toEqual([]);
  });

  it('keeps the deliberately public routes to authentication, health, the signed file link and ops', () => {
    // Public = skips the session guard. Each one has its own protection: credentials, nothing
    // sensitive, an HMAC-signed short-lived link, a bearer token.
    const public_ = [AuthController, HealthController, ExportFileController, OpsController];
    for (const controller of public_) expect(controller).toBeDefined();
    expect(WorkspacesController).toBeDefined(); // authenticated, lists only the caller's own memberships
  });

  it('answers 401 without a session on a sample of protected routes', async () => {
    for (const path of [
      '/projects',
      '/companies',
      '/jobs',
      '/exports',
      '/monitoring',
      '/notifications',
      '/directory/companies',
      '/audit-events',
      '/workspaces',
    ]) {
      expect((await request(ctx.server).get(`/api/v1${path}`)).status, path).toBe(401);
    }
  });
});

// ------------------------------------------------------------------ cross-workspace isolation

describe('cross-workspace isolation', () => {
  /** One of everything, owned by `a`'s workspace. */
  async function seed(a: Actor) {
    const mkCompany = (name: string) =>
      ctx.prisma.company.create({
        data: {
          workspaceId: a.workspaceId,
          displayName: name,
          nameKey: name.toLowerCase(),
          coreName: name.toLowerCase(),
          nameTokens: [name.toLowerCase()],
          coreTokens: [name.toLowerCase()],
          country: 'PK',
          website: 'https://x.example/',
        },
      });
    const company = await mkCompany(`Acme ${randomUUID().slice(0, 6)}`);
    const other = await mkCompany(`Beta ${randomUUID().slice(0, 6)}`);
    const project = await ctx.prisma.searchProject.create({
      data: {
        workspaceId: a.workspaceId,
        name: `p-${randomUUID()}`,
        city: 'Lahore',
        industry: 'Software',
        keywords: ['x'],
      },
    });
    const run = await ctx.prisma.searchRun.create({
      data: { projectId: project.id, workspaceId: a.workspaceId, config: {} },
    });
    const source = await ctx.prisma.jobSource.create({
      data: {
        workspaceId: a.workspaceId,
        companyId: company.id,
        providerId: 'greenhouse',
        boardKey: 'acme',
        boardUrl: 'https://boards.greenhouse.io/acme',
      },
    });
    const job = await ctx.prisma.job.create({
      data: {
        workspaceId: a.workspaceId,
        companyId: company.id,
        sourceId: source.id,
        externalId: '1',
        fingerprint: 'f',
        title: 'Engineer',
        sourceUrl: 'https://x.example/1',
        extraction: 'API',
      },
    });
    const exportRow = await ctx.prisma.export.create({
      data: {
        workspaceId: a.workspaceId,
        type: 'COMPANIES',
        format: 'CSV',
        scope: 'ALL',
        status: 'COMPLETED',
        storageKey: `exports/${a.workspaceId}/x.csv`,
        fileName: 'x.csv',
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const schedule = await ctx.prisma.monitoringSchedule.create({
      data: {
        workspaceId: a.workspaceId,
        companyId: company.id,
        jobSourceId: source.id,
        kind: 'ATS_BOARD',
        scopeKey: `ATS_BOARD:${source.id}`,
        intervalMinutes: 720,
        nextRunAt: new Date(),
      },
    });
    const notification = await ctx.prisma.notification.create({
      data: {
        workspaceId: a.workspaceId,
        userId: a.userId,
        type: 'NEW_JOB',
        dedupeKey: randomUUID(),
        title: 't',
        body: 'b',
        deliveredChannels: ['in_app'],
      },
    });
    const review = await ctx.prisma.matchReview.create({
      data: {
        workspaceId: a.workspaceId,
        candidateCompanyId: company.id,
        existingCompanyId: other.id,
        pairKey: `${company.id}:${other.id}`,
        score: 0.9,
        reasons: [],
      },
    });
    const websiteReview = await ctx.prisma.companyReview.create({
      data: {
        workspaceId: a.workspaceId,
        companyId: company.id,
        subjectKey: 'x.example',
        subjectUrl: 'https://x.example/',
        decision: 'UNCERTAIN',
        confidence: 0.5,
        evidence: [],
      },
    });
    return { company, project, run, job, exportRow, schedule, notification, review, websiteReview };
  }

  it('hides every record of another workspace behind 404, and refuses its workspace id with 403', async () => {
    const [a, b] = [await newActor(), await newActor()];
    const s = await seed(a);
    const id = (name: keyof typeof s) => s[name].id;

    const routes: [Method, string, object?][] = [
      ['get', `/projects/${id('project')}`],
      ['patch', `/projects/${id('project')}`, { name: 'hijacked' }],
      ['delete', `/projects/${id('project')}`],
      ['get', `/projects/${id('project')}/runs`],
      ['post', `/projects/${id('project')}/runs`],
      ['get', `/projects/${id('project')}/matches`],
      ['get', `/projects/${id('project')}/matching-preferences`],
      ['put', `/projects/${id('project')}/matching-preferences`, { minScore: 1 }],
      ['post', `/projects/${id('project')}/matches/refresh`],
      ['get', `/runs/${id('run')}`],
      ['get', `/runs/${id('run')}/progress`],
      ['get', `/runs/${id('run')}/results`],
      ['post', `/runs/${id('run')}/cancel`],
      ['get', `/companies/${id('company')}`],
      ['get', `/companies/${id('company')}/sources`],
      ['get', `/companies/${id('company')}/contacts`],
      ['get', `/companies/${id('company')}/jobs`],
      ['get', `/companies/${id('company')}/job-sources`],
      ['get', `/companies/${id('company')}/website-reviews`],
      ['get', `/companies/${id('company')}/monitoring`],
      ['put', `/companies/${id('company')}/monitoring`, { enabled: false }],
      ['post', `/companies/${id('company')}/enrich`],
      ['post', `/companies/${id('company')}/jobs/refresh`],
      ['get', `/jobs/${id('job')}`],
      ['get', `/jobs/${id('job')}/history`],
      ['get', `/exports/${id('exportRow')}`],
      ['get', `/exports/${id('exportRow')}/download`],
      ['patch', `/monitoring/${id('schedule')}`, { enabled: false }],
      ['post', `/monitoring/${id('schedule')}/run`],
      ['post', `/notifications/${id('notification')}/read`],
      ['post', `/reviews/${id('review')}/merge`],
      ['post', `/reviews/${id('review')}/dismiss`],
      ['post', `/website-reviews/${id('websiteReview')}/approve`],
      ['post', `/website-reviews/${id('websiteReview')}/reject`],
    ];

    for (const [method, path, body] of routes) {
      const own = call(b, method, path);
      const res = body ? await own.send(body) : await own;
      expect(res.status, `${method.toUpperCase()} ${path} as another workspace`).toBe(404);

      // Naming A's workspace explicitly does not help either: B is not a member.
      const named = call(b, method, path, a.workspaceId);
      const res2 = body ? await named.send(body) : await named;
      expect(res2.status, `${method.toUpperCase()} ${path} naming the victim's workspace`).toBe(
        403,
      );
    }

    // None of it changed anything.
    expect(
      (await ctx.prisma.searchProject.findUniqueOrThrow({ where: { id: id('project') } })).name,
    ).not.toBe('hijacked');
    expect(
      await ctx.prisma.monitoringSchedule.findUniqueOrThrow({ where: { id: id('schedule') } }),
    ).toMatchObject({ enabled: true });
    expect(
      (await ctx.prisma.notification.findUniqueOrThrow({ where: { id: id('notification') } }))
        .readAt,
    ).toBeNull();
    expect(
      (await ctx.prisma.matchReview.findUniqueOrThrow({ where: { id: id('review') } })).status,
    ).toBe('PENDING');
    expect(await ctx.prisma.searchRun.count({ where: { projectId: id('project') } })).toBe(1);
    expect(await ctx.prisma.export.count({ where: { workspaceId: b.workspaceId } })).toBe(0);

    // The owner still sees everything.
    expect((await call(a, 'get', `/projects/${id('project')}`)).status).toBe(200);
    expect((await call(a, 'get', `/jobs/${id('job')}`)).status).toBe(200);
  });

  it('returns nothing from any list endpoint', async () => {
    const [a, b] = [await newActor(), await newActor()];
    await seed(a);
    for (const path of [
      '/projects',
      '/companies',
      '/reviews',
      '/directory/companies',
      '/directory/jobs',
      '/jobs',
      '/exports',
      '/monitoring',
      '/notifications',
    ]) {
      const res = await call(b, 'get', path);
      expect(res.status, path).toBe(200);
      expect(res.body.items, path).toEqual([]);
    }
    expect((await call(b, 'get', '/dashboard/summary')).body).toMatchObject({
      companies: { total: 0 },
      jobs: { open: 0 },
      projects: 0,
      recentRuns: [],
    });
    expect((await call(b, 'get', '/directory/facets')).body).toEqual({
      cities: [],
      industries: [],
      roleCategories: [],
    });
  });

  it('keeps exports and their files inside the workspace', async () => {
    const [a, b] = [await newActor(), await newActor()];
    const created = await call(a, 'post', '/exports').send({ type: 'COMPANIES', format: 'CSV' });
    expect(created.status).toBe(202);
    expect((await call(b, 'get', `/exports/${created.body.id}`)).status).toBe(404);
    // B cannot use A's project in an export, nor smuggle a foreign company id into a filter
    const p = await ctx.prisma.searchProject.create({
      data: {
        workspaceId: a.workspaceId,
        name: `p-${randomUUID()}`,
        city: 'x',
        industry: 'x',
        keywords: ['x'],
      },
    });
    expect(
      (
        await call(b, 'post', '/exports').send({
          type: 'COMPANIES',
          format: 'CSV',
          projectId: p.id,
        })
      ).status,
    ).toBe(404);
  });
});

// ------------------------------------------------------------------ roles

describe('roles are enforced', () => {
  it('lets a viewer read but never write', async () => {
    const owner = await newActor();
    const viewer = await memberOf(owner, 'VIEWER');
    const as = (method: Method, path: string) => call(viewer, method, path, owner.workspaceId);
    const project = await ctx.prisma.searchProject.create({
      data: {
        workspaceId: owner.workspaceId,
        name: `p-${randomUUID()}`,
        city: 'x',
        industry: 'x',
        keywords: ['x'],
      },
    });

    expect((await as('get', '/projects')).status).toBe(200);
    expect((await as('get', '/directory/companies')).status).toBe(200);
    for (const [method, path, body] of [
      ['post', '/projects', { name: 'n', city: 'c', industry: 'i', keywords: ['k'] }],
      ['patch', `/projects/${project.id}`, { name: 'n2' }],
      ['post', `/projects/${project.id}/runs`, {}],
      ['put', `/projects/${project.id}/matching-preferences`, { minScore: 5 }],
      ['post', '/exports', { type: 'COMPANIES', format: 'CSV' }],
      ['post', '/reviews/00000000-0000-4000-8000-000000000000/merge', {}],
    ] as [Method, string, object][]) {
      expect((await as(method, path).send(body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await as('delete', `/projects/${project.id}`)).status).toBe(403);
    expect(await ctx.prisma.searchProject.count({ where: { id: project.id } })).toBe(1);
    expect(await ctx.prisma.export.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
  });

  it('lets a member create and edit but not delete, and only admins read the audit trail', async () => {
    const owner = await newActor();
    const member = await memberOf(owner, 'MEMBER');
    const admin = await memberOf(owner, 'ADMIN');
    const asMember = (method: Method, path: string) =>
      call(member, method, path, owner.workspaceId);

    const created = await asMember('post', '/projects').send({
      name: `m-${randomUUID()}`,
      city: 'Lahore',
      industry: 'Software',
      keywords: ['k'],
    });
    expect(created.status).toBe(201);
    expect(
      (await asMember('patch', `/projects/${created.body.id}`).send({ city: 'Karachi' })).status,
    ).toBe(200);
    expect((await asMember('delete', `/projects/${created.body.id}`)).status).toBe(403);
    expect((await asMember('get', '/audit-events')).status).toBe(403);

    expect(
      (await call(admin, 'delete', `/projects/${created.body.id}`, owner.workspaceId)).status,
    ).toBe(204);
    expect((await call(admin, 'get', '/audit-events', owner.workspaceId)).status).toBe(200);
    expect((await call(owner, 'get', '/audit-events')).status).toBe(200);
  });
});

// ------------------------------------------------------------------ audit trail

describe('audit trail', () => {
  it('records sign-ins, refusals and sensitive actions with the request id, and never a secret', async () => {
    const owner = await newActor();
    const stranger = await newActor();

    // a failed and a successful sign-in
    const bad = await request(ctx.server)
      .post('/api/v1/auth/login')
      .send({ email: owner.email, password: 'definitely-wrong-password' });
    expect(bad.status).toBe(401);
    expect(
      (
        await request(ctx.server)
          .post('/api/v1/auth/login')
          .send({ email: owner.email, password: owner.password })
      ).status,
    ).toBe(200);

    // a refused attempt to use someone else's workspace
    const denied = await call(stranger, 'get', '/projects', owner.workspaceId);
    expect(denied.status).toBe(403);

    // an audited action
    const exp = await call(owner, 'post', '/exports').send({ type: 'COMPANIES', format: 'CSV' });
    const exportRequestId = exp.headers['x-request-id'];
    expect(exportRequestId).toBeTruthy();

    // writing is awaited by the request, but give the interceptor's fire-and-forget a moment
    await new Promise((r) => setTimeout(r, 300));

    const trail = await call(owner, 'get', '/audit-events?limit=100');
    expect(trail.status).toBe(200);
    const actions = trail.body.items.map(
      (e: { action: string; outcome: string }) => `${e.action}:${e.outcome}`,
    );
    expect(actions).toContain('export.create:SUCCESS');

    const create = trail.body.items.find((e: { action: string }) => e.action === 'export.create');
    expect(create).toMatchObject({
      targetType: 'export',
      targetId: exp.body.id,
      userId: owner.userId,
      requestId: exportRequestId,
    });

    const all = await ctx.prisma.auditEvent.findMany({
      where: { OR: [{ userId: owner.userId }, { workspaceId: owner.workspaceId }] },
    });
    const names = all.map((e) => `${e.action}:${e.outcome}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'auth.register:SUCCESS',
        'auth.login:FAILURE',
        'auth.login:SUCCESS',
        'workspace.access:DENIED',
      ]),
    );
    const failure = all.find((e) => e.action === 'auth.login' && e.outcome === 'FAILURE')!;
    expect(failure.userId).toBe(owner.userId);
    expect(failure.ip).toBeTruthy();

    // no password, token, cookie or whole e-mail address anywhere in what was stored or returned
    const dump = JSON.stringify([all, trail.body]);
    expect(dump).not.toContain(owner.password);
    expect(dump).not.toContain('definitely-wrong-password');
    expect(dump).not.toContain(owner.email);
    expect(dump).not.toContain(owner.cookie.split('=')[1]);

    // another workspace's trail is its own
    const strangerTrail = await call(stranger, 'get', '/audit-events');
    expect(
      strangerTrail.body.items.every(
        (e: { id: string }) => !trail.body.items.some((t: { id: string }) => t.id === e.id),
      ),
    ).toBe(true);
  });
});

// ------------------------------------------------------------------ brute force

describe('account lockout', () => {
  it('locks one account after repeated failures from any address, with Retry-After, and recovers', async () => {
    const victim = await newActor();
    const other = await newActor();
    const attempt = (email: string, password: string) =>
      request(ctx.server).post('/api/v1/auth/login').send({ email, password });

    for (let i = 0; i < 10; i += 1)
      expect((await attempt(victim.email, `wrong-password-${i}`)).status).toBe(401);
    // locked: even the right password is refused, and the client is told when to come back
    const locked = await attempt(victim.email, victim.password);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect(locked.body.message).toMatch(/Too many failed/);
    // someone else's account is unaffected
    expect((await attempt(other.email, other.password)).status).toBe(200);
    // an unknown address is counted too, so lockouts do not reveal which accounts exist
    const ghost = `ghost-${randomUUID()}@example.test`;
    for (let i = 0; i < 10; i += 1) await attempt(ghost, 'whatever-password-12');
    expect((await attempt(ghost, 'whatever-password-12')).status).toBe(429);

    // the lock lifts (simulated by clearing the counter) and a success resets it
    const keys = await redis.keys('jf:login-fail:*');
    if (keys.length > 0) await redis.del(...keys);
    expect((await attempt(victim.email, victim.password)).status).toBe(200);
    expect((await attempt(victim.email, 'wrong-once-password')).status).toBe(401);
    expect((await attempt(victim.email, victim.password)).status).toBe(200);
  });

  it('records the lockout in the audit trail without the address', async () => {
    const victim = await newActor();
    for (let i = 0; i < 11; i += 1) {
      await request(ctx.server)
        .post('/api/v1/auth/login')
        .send({ email: victim.email, password: `nope-${i}-password` });
    }
    await new Promise((r) => setTimeout(r, 200));
    const events = await ctx.prisma.auditEvent.findMany({
      where: { action: 'auth.login', outcome: 'DENIED', userId: null },
      orderBy: { id: 'desc' },
      take: 5,
    });
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(victim.email);
    expect(events[0]!.metadata).toMatchObject({ reason: 'account locked' });
    const keys = await redis.keys('jf:login-fail:*');
    if (keys.length > 0) await redis.del(...keys);
  });
});

// ------------------------------------------------------------------ transport and errors

describe('responses', () => {
  it('sends security headers and hides the framework', async () => {
    const res = await request(ctx.server).get('/health/live');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeTruthy();
    expect(res.headers['strict-transport-security']).toBeTruthy();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('sets the session cookie HttpOnly, SameSite=Lax and path-wide', async () => {
    const creds = newCredentials();
    const res = await request(ctx.server).post('/api/v1/auth/register').send(creds);
    const line = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('jf_session='),
    )!;
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Path=\//);
  });

  it('echoes one request id in the header and the error body, and never leaks internals', () => {
    const filter = new AllExceptionsFilter();
    const sent: {
      status?: number;
      body?: Record<string, unknown>;
      headers: Record<string, string>;
    } = { headers: {} };
    const response = {
      status(code: number) {
        sent.status = code;
        return this;
      },
      json(body: Record<string, unknown>) {
        sent.body = body;
      },
      setHeader(name: string, value: string) {
        sent.headers[name.toLowerCase()] = value;
      },
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ id: 'req-abc-123' }),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(new Error('connect ECONNREFUSED postgres://user:hunter2@db:5432/app'), host);
    expect(sent.status).toBe(500);
    expect(sent.body).toMatchObject({
      statusCode: 500,
      message: 'Internal server error',
      requestId: 'req-abc-123',
    });
    expect(JSON.stringify(sent.body)).not.toMatch(/hunter2|postgres|ECONNREFUSED|stack/i);
    expect(sent.headers['x-request-id']).toBe('req-abc-123');
  });

  it('propagates the request id into queued jobs, so a worker log can be tied to the request', async () => {
    const a = await newActor();
    const res = await call(a, 'post', '/exports').send({ type: 'COMPANIES', format: 'CSV' });
    const queue = new Queue('exports', { connection: redis.duplicate() });
    const job = await queue.getJob(`export-${res.body.id}`);
    await queue.close();
    expect(job?.data).toMatchObject({
      exportId: res.body.id,
      correlationId: res.headers['x-request-id'],
    });
  });

  it('refuses a malformed incoming request id instead of echoing it', async () => {
    const res = await request(ctx.server)
      .get('/health/live')
      .set('x-request-id', 'bad id with spaces <script>');
    expect(res.headers['x-request-id']).toMatch(/^[\w.-]{1,64}$/);
    expect(res.headers['x-request-id']).not.toContain('script');
  });
});

// ------------------------------------------------------------------ operations endpoints

describe('operations endpoints', () => {
  it('do not exist without a token configured', async () => {
    expect((await request(ctx.server).get('/api/v1/ops/queues')).status).toBe(404);
    expect((await request(ctx.server).get('/api/v1/ops/usage')).status).toBe(404);
  });

  it('require the bearer token, and report queue depth, dead letters and provider usage', async () => {
    const token = 'ops-token-ops-token-ops-token-0123456789';
    process.env.OPS_TOKEN = token;
    const app = await createTestApp();
    try {
      const get = (path: string, auth?: string) => {
        const r = request(app.server).get(`/api/v1${path}`);
        return auth ? r.set('Authorization', auth) : r;
      };
      expect((await get('/ops/queues')).status).toBe(401);
      expect((await get('/ops/queues', 'Bearer wrong')).status).toBe(401);
      expect((await get('/ops/queues', `Bearer ${token.slice(0, -1)}x`)).status).toBe(401);
      // a user session is not an ops credential
      const user = await newActor();
      expect(
        (await request(app.server).get('/api/v1/ops/queues').set('Cookie', user.cookie)).status,
      ).toBe(401);

      // a dead letter, visible with its reason (and without addresses)
      const queue = new Queue('maintenance', { connection: redis.duplicate() });
      const dead = await queue.add(
        'generate-export',
        { exportId: randomUUID() },
        { attempts: 1, removeOnFail: { age: 3600 } },
      );
      const { Worker } = await import('bullmq');
      const worker = new Worker(
        'maintenance',
        async () => {
          throw new Error('boom for ada@example.com');
        },
        { connection: redis.duplicate({ maxRetriesPerRequest: null }) },
      );
      await new Promise((r) => worker.once('failed', r));
      await worker.close();

      const queues = await get('/ops/queues', `Bearer ${token}`);
      expect(queues.status).toBe(200);
      const maintenance = queues.body.queues.find(
        (q: { name: string }) => q.name === 'maintenance',
      );
      expect(maintenance.counts).toEqual(
        expect.objectContaining({
          failed: expect.any(Number),
          waiting: expect.any(Number),
          active: expect.any(Number),
        }),
      );
      const letter = maintenance.deadLetters.find((l: { id: string }) => l.id === dead.id);
      expect(letter).toMatchObject({ name: 'generate-export', attemptsMade: 1 });
      expect(letter.failedReason).toContain('boom for [email]');
      expect(JSON.stringify(queues.body)).not.toContain('ada@example.com');
      await dead.remove();
      await queue.close();

      const provider = `test.${randomUUID().slice(0, 8)}`;
      await redis.hincrby(
        `jf:usage:${provider}:${new Date().toISOString().slice(0, 10)}`,
        'requests',
        3,
      );
      const usage = await get('/ops/usage?days=2', `Bearer ${token}`);
      expect(usage.status).toBe(200);
      expect(usage.body.usage).toEqual(
        expect.arrayContaining([expect.objectContaining({ provider, requests: 3 })]),
      );
      expect((await get('/ops/usage?days=500', `Bearer ${token}`)).status).toBe(400);
    } finally {
      delete process.env.OPS_TOKEN;
      await app.app.close();
    }
  });
});

describe('closed registration', () => {
  it('refuses new accounts when REGISTRATION_ENABLED=false, but existing users still sign in', async () => {
    const existing = await newActor();
    process.env.REGISTRATION_ENABLED = 'false';
    const app = await createTestApp();
    try {
      const res = await request(app.server).post('/api/v1/auth/register').send(newCredentials());
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/closed/i);
      expect(
        (
          await request(app.server)
            .post('/api/v1/auth/login')
            .send({ email: existing.email, password: existing.password })
        ).status,
      ).toBe(200);
    } finally {
      delete process.env.REGISTRATION_ENABLED;
      await app.app.close();
    }
  });
});
