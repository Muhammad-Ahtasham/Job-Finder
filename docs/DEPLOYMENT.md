# Deployment

This describes how to run the platform in production with Docker Compose on a single host, what each
part does, and how to update, scale and roll back. It is written for the stack in
`docker-compose.prod.yml`; the same images run on any container platform.

> **Read [SECURITY.md](SECURITY.md) and the "Before you go live" checklist below first.** The
> application refuses to start with a weak production configuration, but only you can check the host,
> DNS, backups and secrets.

## Architecture

```
internet ──► proxy (Caddy, :80/:443, automatic TLS)
                │
                ▼
              web  (Next.js, :3000)  ── rewrites /api/* ──►  api (NestJS, :4000)
                                                               │
                         ┌─────────────────────────────────────┤
                         ▼                                     ▼
                     postgres                               redis ◄── worker (BullMQ consumers,
                  (system of record)                  (queues, rate limits,     scheduler, crawler)
                                                       usage counters)
```

- **Only the proxy is published.** Postgres, Redis, the API and the worker are on a private network;
  the API is reachable only through the web server, so the session cookie is first-party and there is
  no CORS surface.
- **`migrate`** is a one-shot container that applies database migrations and exits. `api` and `worker`
  start only after it succeeded.
- **The worker is the only component that crawls the internet** (company websites, career pages,
  ATS APIs, search providers) and the only one that talks to the AI provider. It has no inbound port.
- **Exports** are built by the worker and stored under `/data/exports` (a shared volume) or in an
  S3-compatible bucket. The API streams them through short-lived signed links.

## Requirements

- A Linux host with Docker Engine 24+ and the Compose plugin, **4 GB RAM minimum** (building the images
  needs more than running them: build on CI and pull, or give the host 8 GB), 20 GB disk.
- A DNS name pointing at the host, ports 80 and 443 open.
- Outbound internet access for the worker (it crawls company sites and calls providers).

## First deployment

```bash
git clone <repo> && cd <repo>
cp .env.production.example .env.production      # fill in EVERY value; secrets: openssl rand -hex 32
chmod 600 .env.production

export SERVICE_VERSION=$(git rev-parse --short HEAD)
docker compose -f docker-compose.prod.yml --env-file .env.production build
docker compose -f docker-compose.prod.yml --env-file .env.production up -d

docker compose -f docker-compose.prod.yml ps                       # api/worker/web "healthy", migrate "exited (0)"
docker compose -f docker-compose.prod.yml logs migrate             # the migrations that were applied
curl -fsS https://$DOMAIN/health/ready    # NOTE: served by the API path below if you route it; see "Health checks"
```

Create the first account at `https://<domain>/register`, then close sign-up if the service is private:
set `REGISTRATION_ENABLED=false` in `.env.production` and `docker compose ... up -d api`.

### Configuration is validated at start-up

The API and worker parse their environment with strict schemas and exit with a readable list of
problems. In production they additionally **refuse to start** when:

| Setting                      | Requirement                                             |
| ---------------------------- | ------------------------------------------------------- |
| `WEB_ORIGIN`                 | every origin is `https://`                              |
| `SESSION_COOKIE_SECURE`      | not `false`                                             |
| `EXPORT_LINK_SECRET`         | set, at least 32 characters                             |
| `OPS_TOKEN` (if set)         | at least 32 characters                                  |
| `DISCOVERY_CONTACT` (worker) | set (an email or URL; sent in the crawler's User-Agent) |
| `EXPORT_S3_*` (when `s3`)    | bucket and credentials present                          |
| `DATABASE_URL` / `REDIS_URL` | valid `postgres://` / `redis://` URLs                   |

`docker compose ... config` also fails early if a `:?` variable is empty.

## Updating

```bash
git pull
export SERVICE_VERSION=$(git rev-parse --short HEAD)
docker compose -f docker-compose.prod.yml --env-file .env.production build
docker compose -f docker-compose.prod.yml --env-file .env.production up -d
```

`up -d` re-creates only what changed. The sequence is safe:

1. `migrate` runs first (`prisma migrate deploy` is idempotent and applies only pending migrations).
2. `api`/`worker` get a graceful stop: the API finishes requests; the worker (60 s grace) lets running
   BullMQ jobs finish and closes its consumers; jobs it did not finish are retried by the queue.
3. New containers start and pass their health checks.

**Migrations must be backward compatible with the previous release** (add before you remove; never
rename a column in one step), because old and new containers overlap for a few seconds. CI enforces
that `schema.prisma` and `prisma/migrations` agree (`pnpm --filter @jobfinder/database check:migrations`).

### Rolling back

1. Roll back the **images**: `SERVICE_VERSION=<previous sha>` with the images still on the host (or pulled
   from the registry), then `up -d`.
2. Migrations are **not** rolled back automatically. If a release needs a down-migration, write and test a
   new forward migration. If data was damaged, restore from backup ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).

## CI/CD

- `.github/workflows/ci.yml` — on every push/PR: formatting, lint, typecheck, build, the full test suite
  against real Postgres and Redis, a migrations-vs-schema drift check, a dependency audit, and a build of
  every Docker image.
- `.github/workflows/release.yml` — on a `v*` tag: builds the four images and pushes them to GHCR tagged with
  the version and git SHA. Deployment itself is deliberately a manual, reviewed step (the commands above); add
  your own deploy job once the target environment and its secrets exist.

## Scaling and capacity

- **API**: stateless; run several replicas behind the proxy. Rate limits and account lockouts are counted
  in Redis, so they hold across replicas.
- **Worker**: stateless; run several replicas. Queue consumers and the scheduler are safe to run in parallel
  (due schedules are claimed atomically; jobs have deterministic ids). Tune `*_CONCURRENCY` per queue.
  Per-host crawl politeness and provider rate limits are enforced through Redis, shared by all replicas.
- **Postgres / Redis**: a single instance each in this stack. Redis must keep `noeviction` and AOF
  (configured) — it holds queued work. For HA use managed services and set `DATABASE_URL`/`REDIS_URL`.
- Exports are capped (`EXPORT_MAX_ROWS`, default 100 000) and limited to 3 in progress per workspace.

## Health checks and monitoring

| What                 | Where                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------- |
| API liveness         | `GET /health/live` (container health check)                                                   |
| API readiness        | `GET /health/ready`: Postgres, Redis, worker heartbeat                                        |
| Worker               | container health check reads its Redis heartbeat                                              |
| Queues, dead letters | `GET /api/v1/ops/queues` with `Authorization: Bearer $OPS_TOKEN`                              |
| Provider usage       | `GET /api/v1/ops/usage?days=7` (same token)                                                   |
| Errors               | Sentry, if `SENTRY_DSN` is set (events are scrubbed of credentials, bodies, e-mail addresses) |
| Logs                 | JSON on stdout, one request id per request (see [RUNBOOK.md](RUNBOOK.md))                     |

`/health/*` is excluded from the `/api` prefix; route it at the proxy if you want an external probe
(for example `handle /health/* { reverse_proxy api:4000 }` in `docker/Caddyfile`), or probe the container.

## Before you go live

- [ ] `.env.production` has unique, random secrets and is `chmod 600` and **not** in git.
- [ ] DNS points at the host; `https://<domain>` serves a valid certificate.
- [ ] `docker compose ... ps` shows `api`, `worker`, `web`, `postgres`, `redis` **healthy**.
- [ ] `TRUST_PROXY_HOPS` equals the real number of proxies (Caddy + web = 2). Check: sign in and look at the
      `ip` of your own `auth.login` event in `GET /api/v1/audit-events` — it must be YOUR address.
- [ ] A **backup has been taken and restored once** on a scratch machine ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).
- [ ] Sentry (or your log alerting) receives a test error; someone is on the receiving end.
- [ ] `DISCOVERY_CONTACT` is a mailbox that is read (site operators will write to it).
- [ ] You have reviewed `docs/provider-terms-register.md` for every enabled discovery provider.
- [ ] Sign-up policy decided (`REGISTRATION_ENABLED`).
