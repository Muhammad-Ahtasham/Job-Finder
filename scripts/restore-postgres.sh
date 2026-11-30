#!/usr/bin/env sh
# Restore a dump made by backup-postgres.sh.
#
#   ./scripts/restore-postgres.sh <dump file> [--yes-restore-over]
#
# Restores into TARGET_DB (default: the stack's POSTGRES_DB; created if it does not exist). If that
# database already contains tables the script REFUSES unless you pass --yes-restore-over: restoring
# replaces them. Stop api/worker/web first so nothing writes during the restore.
#
#   COMPOSE   how to reach the stack (default: the production compose file)
#   TARGET_DB database to restore into (default: $POSTGRES_DB inside the postgres container)
set -eu

COMPOSE=${COMPOSE:-"docker compose -f docker-compose.prod.yml --env-file .env.production"}
dump=${1:-}
confirm=${2:-}
if [ -z "$dump" ] || [ ! -s "$dump" ]; then
  echo "usage: $0 <dump file> [--yes-restore-over]   (file missing or empty: '${dump}')" >&2
  exit 2
fi

target=${TARGET_DB:-$($COMPOSE exec -T postgres sh -c 'printf %s "$POSTGRES_DB"')}
case "$target" in
  *[!a-zA-Z0-9_]*|"") echo "refusing TARGET_DB '$target': letters, digits and _ only" >&2; exit 2 ;;
esac

psql_admin() { $COMPOSE exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d postgres -tA -v ON_ERROR_STOP=1 $*"; }
psql_target() { $COMPOSE exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d $target -tA -v ON_ERROR_STOP=1 $*"; }

exists=$(psql_admin "-c \"SELECT 1 FROM pg_database WHERE datname='$target'\"")
if [ -z "$exists" ]; then
  echo "creating database $target"
  psql_admin "-c \"CREATE DATABASE $target\"" > /dev/null
else
  tables=$(psql_target "-c \"SELECT count(*) FROM information_schema.tables WHERE table_schema='public'\"")
  if [ "${tables:-0}" -gt 0 ] && [ "$confirm" != "--yes-restore-over" ]; then
    echo "REFUSING: database '$target' already has $tables tables; restoring replaces them." >&2
    echo "Take a backup first, stop api/worker/web, then re-run with --yes-restore-over." >&2
    exit 1
  fi
fi

echo "restoring $dump into $target ..."
$COMPOSE exec -T postgres sh -c "pg_restore -U \"\$POSTGRES_USER\" -d $target --clean --if-exists --no-owner --exit-on-error" < "$dump"

echo "restore OK. Row counts:"
for t in users workspaces companies jobs job_checks job_observations audit_events; do
  n=$(psql_target "-c \"SELECT count(*) FROM $t\"" 2>/dev/null || echo "n/a")
  printf '  %-18s %s\n' "$t" "$n"
done
