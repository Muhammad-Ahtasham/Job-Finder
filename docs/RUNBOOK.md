# Operations runbook

Day-two operations: how to see what the system is doing, and what to do when it is not doing it.

## Following one request end to end

Every API response carries `x-request-id` (and every error body a `requestId`). That one id appears in:

- the API's JSON logs (`req.id`),
- the `audit_events` row of a sensitive action (`request_id`),
- the **queue job** the request created (`correlationId` in the job data → the worker's `Job started` /
  `Job failed` log lines),
- the Sentry event of an error (`request_id` / `correlation_id` tags).

So: a user reports "my export failed" → find the export's request id in `audit_events`
(`action = 'export.create'`) → `docker compose logs worker | grep <id>`.

```bash
docker compose -f docker-compose.prod.yml logs -f api worker        # JSON, one object per line
docker compose -f docker-compose.prod.yml logs worker | grep '"deadLetter":true'
```

## Queue and provider monitoring

Set `OPS_TOKEN` (≥ 32 chars). Then:

```bash
curl -s -H "Authorization: Bearer $OPS_TOKEN" https://<domain>/api/v1/ops/queues | jq
curl -s -H "Authorization: Bearer $OPS_TOKEN" 'https://<domain>/api/v1/ops/usage?days=7' | jq
```

`/ops/queues` lists every queue (`maintenance`, `discovery-runs`, `discovery.<provider>`, `company-enrichment`,
`job-discovery`, `job-matching`, `exports`, `monitoring`) with `waiting / active / delayed / failed` counts,
`oldestWaitingMs` and the newest **dead letters** (jobs that used up their retries, with the failure reason).
`/ops/usage` shows, per provider and day, requests, errors, timeouts, rate-limited calls and average latency
(`discovery.*` search providers, `ats.*` job boards, `ai.anthropic`).

### What to alert on

| Signal                                            | Meaning / first action                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/health/ready` ≠ `ok`                            | `database`/`redis` down → check the containers; `worker: down` → the worker stopped publishing its heartbeat |
| `oldestWaitingMs` > 10 min on any queue           | no consumer for that queue: is the worker up? is it saturated (`*_CONCURRENCY`)?                             |
| `failed` growing on a queue                       | dead letters: read `deadLetters[].failedReason`; a provider outage looks like many `TIMEOUT`/`HTTP_5xx`      |
| a provider's `errors/requests` > 30 % in `/usage` | provider outage or rate limiting; discovery retries with backoff and records `provider.errors` on the run    |
| Sentry: new issue                                 | has `request_id`/`correlation_id`; look up the logs                                                          |
| audit: many `auth.login` `DENIED`/`FAILURE`       | credential stuffing; lockouts are automatic, consider blocking the source at the proxy                       |
| audit: `workspace.access` `DENIED`                | someone tried another workspace's id; check the actor                                                        |
| monitoring schedules `FAILING` (5+ failures)      | `GET /api/v1/monitoring`: `lastError` says why; the jobs are untouched (a failure never closes a job)        |

## Common situations

**A deploy fails at `migrate`.** `docker compose logs migrate`. The API and worker did not start, so the
previous version is still serving. Fix forward (a new migration) or roll the images back; never edit an
applied migration.

**Redis was flushed or lost.** Nothing is lost permanently: within a minute the reconcilers re-enqueue
discovery runs, enrichments, job runs, exports and due monitoring schedules from Postgres. Rate-limit
counters and the last days of usage counters restart from zero.

**Worker killed mid-job (OOM, host reboot).** BullMQ marks the job stalled and re-runs it; the processors are
idempotent (unique keys, claim-then-work updates, deterministic job ids). Watch for repeated
`Job stalled` lines: that is a job too heavy for the container.

**A queue is backed up.** Check `/ops/usage` for a provider failing slowly (timeouts hold concurrency slots).
Raise the queue's `*_CONCURRENCY` or add worker replicas; per-provider and per-domain rate limits are
shared through Redis, so more replicas do not hammer a site harder.

**Export stuck in `RUNNING`.** The reconciler re-enqueues it after 15 minutes. Files over `EXPORT_MAX_ROWS`
fail immediately with `EXPORT_TOO_LARGE` and a message; narrow the filters.

**Stop all scheduled monitoring now** (provider incident, crawler complaint): set `MONITOR_ENABLED=false`,
`docker compose ... up -d worker`. Schedules and notifications are kept. To pause one company:
`PUT /api/v1/companies/:id/monitoring {"enabled": false}`.

**A site operator asks you to stop crawling them.** Disable the company's monitoring and mark its website
unverified; the crawler also honours robots.txt automatically. The address to expect the email on is your
`DISCOVERY_CONTACT`.

**Someone is locked out.** The lock lifts by itself after `LOGIN_LOCKOUT_MINUTES`; to lift it now, delete the
Redis key `jf:login-fail:<sha256(email) first 16 hex chars>`.

**Rotate a secret.** `EXPORT_LINK_SECRET`: change and restart the API (links already issued stop working;
they live 60 s). `OPS_TOKEN`: change and restart. `POSTGRES_PASSWORD`/`REDIS_PASSWORD`: change in the data
store first, then in `.env.production`, then restart everything. Session tokens are random and stored hashed:
there is no key to rotate; to sign everyone out, `DELETE FROM sessions`.

## Retention

| Data              | Kept                                                                                               | Setting                 |
| ----------------- | -------------------------------------------------------------------------------------------------- | ----------------------- |
| Sessions          | idle 24 h / absolute 7 d                                                                           | `SESSION_*`             |
| Export files      | 7 days (record stays as history)                                                                   | `EXPORT_RETENTION_DAYS` |
| Audit events      | 365 days                                                                                           | `AUDIT_RETENTION_DAYS`  |
| Failed queue jobs | 1 day (the dead-letter view); the owning record (export, run, check) keeps the failure permanently | per producer            |
| Provider usage    | 35 days                                                                                            | fixed                   |
| Job history       | indefinitely (append-only)                                                                         | —                       |
