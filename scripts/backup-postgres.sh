#!/usr/bin/env sh
# Consistent, verified, rotated PostgreSQL backup of the running stack.
#
#   COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production" \
#   BACKUP_DIR=/var/backups/jobfinder KEEP=14 ./scripts/backup-postgres.sh
#
# Writes <BACKUP_DIR>/jobfinder-<UTC timestamp>.dump (pg_dump custom format, compressed), checks that
# the file can be read back, and keeps the newest KEEP files. Copy them OFF this host.
set -eu

COMPOSE=${COMPOSE:-"docker compose -f docker-compose.prod.yml --env-file .env.production"}
BACKUP_DIR=${BACKUP_DIR:-./backups}
KEEP=${KEEP:-14}

mkdir -p "$BACKUP_DIR"
umask 077
stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)
file="$BACKUP_DIR/jobfinder-$stamp.dump"

# Dump to a temporary name first: a half-written file must never look like a backup.
if ! $COMPOSE exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner' > "$file.part"; then
  rm -f "$file.part"
  echo "backup FAILED: pg_dump returned an error" >&2
  exit 1
fi

# Verify: the archive's table of contents must be readable, and the file must not be empty.
if [ ! -s "$file.part" ] || ! $COMPOSE exec -T postgres pg_restore -l < "$file.part" > /dev/null; then
  rm -f "$file.part"
  echo "backup FAILED: the dump could not be read back" >&2
  exit 1
fi

mv "$file.part" "$file"
size=$(wc -c < "$file" | tr -d ' ')
echo "backup OK: $file ($size bytes)"

# Rotate: delete everything but the newest KEEP dumps.
ls -1t "$BACKUP_DIR"/jobfinder-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -f "$old"
  echo "rotated out: $old"
done
