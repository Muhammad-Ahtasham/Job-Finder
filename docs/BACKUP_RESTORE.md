# Backup and restore

What must be backed up, how, how often, and — the part that matters — how to prove a backup works.

## What holds state

| Data                                    | Where                                   | Back up?                          | Notes                                                                                                                                                                                                                              |
| --------------------------------------- | --------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Companies, jobs, history, users, audit  | **Postgres** (`postgres-data`)          | **Yes, always**                   | The system of record.                                                                                                                                                                                                              |
| Export files                            | `exports-data` volume, or the S3 bucket | Optional                          | Regenerable on demand and deleted after `EXPORT_RETENTION_DAYS` anyway. Export _records_ are in Postgres.                                                                                                                          |
| Queued work, rate-limit counters, usage | **Redis** (`redis-data`)                | No (nice to have)                 | Queued jobs are re-derived from Postgres: a reconciler re-enqueues lost discovery runs, enrichments, job runs, exports and monitoring schedules. Losing Redis loses only in-flight timing and the last few days of usage counters. |
| Secrets                                 | `.env.production`                       | **Yes, separately and encrypted** | Losing `EXPORT_LINK_SECRET` only invalidates links already issued. Losing `POSTGRES_PASSWORD` is recoverable only with the data volume.                                                                                            |
| Caddy certificates                      | `caddy-data`                            | No                                | Re-issued automatically.                                                                                                                                                                                                           |

## Backing up Postgres

`scripts/backup-postgres.sh` writes a compressed, consistent `pg_dump` (custom format) with a timestamp,
verifies it is readable, and keeps the newest N copies:

```bash
COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production" \
BACKUP_DIR=/var/backups/jobfinder KEEP=14 \
  ./scripts/backup-postgres.sh
```

Schedule it (cron, systemd timer) at least **daily**, and copy the files **off the host** (object storage,
another machine). A backup on the same disk as the database is not a backup.

```cron
17 3 * * *  cd /opt/jobfinder && COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production" BACKUP_DIR=/var/backups/jobfinder ./scripts/backup-postgres.sh >> /var/log/jobfinder-backup.log 2>&1
```

For point-in-time recovery (losing less than a day), use WAL archiving or a managed Postgres with PITR
instead; `pg_dump` is a daily snapshot, so the recovery point objective (RPO) is up to 24 h.

Export files on a volume:

```bash
docker run --rm -v jobfinder_exports-data:/data -v /var/backups/jobfinder:/out alpine \
  tar czf /out/exports-$(date +%F).tgz -C /data .
```

## Restoring

**Restore into a clean database. Never restore over a running production database to "test".**

```bash
COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production"

$COMPOSE stop api worker web                       # nothing may write while we restore
./scripts/restore-postgres.sh /var/backups/jobfinder/jobfinder-2026-11-26T03-17-00Z.dump
$COMPOSE up -d                                     # migrate brings an older dump up to the current schema
```

`restore-postgres.sh` refuses to run without an explicit `--yes-restore-over` confirmation when the target
database is not empty, drops and recreates objects from the dump (`pg_restore --clean --if-exists`), and
prints row counts of the main tables so you can compare them with expectations.

After a restore:

1. `docker compose logs migrate` — pending migrations are applied to the restored data.
2. `GET /health/ready` is `ok`; sign in; open a company and a project.
3. Monitoring schedules whose `next_run_at` is in the past run at once, in batches (`MONITOR_BATCH_SIZE`).
4. Redis can be empty: it refills itself.

## Prove it: the restore drill

A backup nobody has restored is a hope. Do this **before launch and every quarter**:

1. Take a backup with the script.
2. On a scratch machine (or a throw-away Compose project with different volumes), start only Postgres and
   restore the file with `restore-postgres.sh`.
3. Start the full stack against it; sign in; confirm companies, jobs and audit events are present.
4. Record the date, the dump size, the restore duration and who did it. The restore duration is your real
   recovery time objective (RTO).

## Retention and privacy

- Backups contain everything, including users' e-mail addresses and password **hashes** (Argon2id). Treat them
  like production: encrypt at rest, restrict access, expire them (`KEEP`, lifecycle rules).
- Deleting a user's data from production does not delete it from older backups; state your backup retention in
  your privacy policy.
- Audit events are deleted from the database after `AUDIT_RETENTION_DAYS` (365 by default); backups keep what
  they held when they were taken.
