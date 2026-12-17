#!/usr/bin/env bash
# Nightly backup for the SalePilot production VM. Installed as
# /usr/local/bin/sp-backup.sh, run by /etc/cron.d/sp-backup at 02:30 UTC.
#
# Dumps Postgres and tars the uploads + archives volumes, keeps 7 days on the
# VM and copies everything to Cloud Storage (the bucket deletes after 30 days).
# Local copies alone do not survive losing the VM - that is how the OCI data
# was lost in 2026-07.
#
# Restore:   gsutil cp gs://$BUCKET/db/<file>.sql.gz - | gunzip | \
#              sudo docker exec -i salepilot-postgres psql -U postgres -d salepilot_prod
set -euo pipefail

BUCKET="${BUCKET:-salepilot-backups-indigo}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/salepilot}"
DB_CONTAINER="${DB_CONTAINER:-salepilot-postgres}"
DB_NAME="${DB_NAME:-salepilot_prod}"
STAMP="$(date -u +%F-%H%M)"
mkdir -p "$BACKUP_DIR"

DB_FILE="$BACKUP_DIR/db-$STAMP.sql.gz"
docker exec "$DB_CONTAINER" pg_dump -U postgres --no-owner "$DB_NAME" | gzip > "$DB_FILE"
# An empty or truncated dump must fail loudly, not overwrite good backups quietly.
[ "$(gunzip -c "$DB_FILE" | tail -c 200 | grep -c 'PostgreSQL database dump complete')" = 1 ] \
  || { echo "$(date -Is) ERROR: dump incomplete"; exit 1; }
gsutil -q cp "$DB_FILE" "gs://$BUCKET/db/"

for vol in uploads archives; do
  src="/var/lib/docker/volumes/salepilot_${vol}/_data"
  [ -d "$src" ] || continue
  f="$BACKUP_DIR/$vol-$STAMP.tar.gz"
  tar -czf "$f" -C "$src" .
  gsutil -q cp "$f" "gs://$BUCKET/$vol/"
done

find "$BACKUP_DIR" -type f -mtime +7 -delete
echo "$(date -Is) OK $(du -h "$DB_FILE" | cut -f1) -> gs://$BUCKET"
