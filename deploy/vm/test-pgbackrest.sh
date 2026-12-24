#!/usr/bin/env bash
# Proves the database image's backup and point-in-time restore on a machine
# with Docker, before any server (docs/deployment.md §6, "Backups"):
#
#   deploy/vm/test-pgbackrest.sh
#
# It builds deploy/vm/postgres, starts it as compose.yaml does (WAL archived
# by pgBackRest), takes a full backup, writes a row, notes the time, writes
# a second row, then restores to the time noted and checks that the first row
# is there and the second is not. The repository is a local folder, not a
# bucket: the bucket's settings are checked on the server, by `check`.
# Everything it makes is removed when it ends.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
RUN=brixa-pgbackrest-test-$$
IMAGE=$RUN-image
CONF=$(mktemp -d)

cleanup() {
  docker rm -f "$RUN" > /dev/null 2>&1 || true
  docker volume rm "$RUN-data" "$RUN-repo" > /dev/null 2>&1 || true
  docker image rm "$IMAGE" > /dev/null 2>&1 || true
  rm -rf "$CONF"
}
trap cleanup EXIT

docker build -q -t "$IMAGE" "$HERE/postgres" > /dev/null

# Settings of its own, close to pgbackrest.conf.example's: a folder in place of
# the bucket, and a cipher passphrase made for the run. It does not read the
# example, so a change there is made here too before running this.
cat > "$CONF/pgbackrest.conf" <<EOF
[global]
repo1-type=posix
repo1-path=/var/lib/pgbackrest
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=$(openssl rand -base64 48 | tr -d '\n')
repo1-retention-full=2
start-fast=y
compress-type=zst
log-level-console=warn
log-level-file=off

[brixa]
pg1-path=/var/lib/postgresql/data
pg1-user=hospital
pg1-database=hospital
EOF
chmod 644 "$CONF/pgbackrest.conf"

# The database, as compose.yaml starts it.
start() {
  docker run -d --name "$RUN" \
    -e POSTGRES_USER=hospital -e POSTGRES_PASSWORD=test -e POSTGRES_DB=hospital \
    -v "$RUN-data:/var/lib/postgresql/data" -v "$RUN-repo:/var/lib/pgbackrest" \
    -v "$CONF/pgbackrest.conf:/etc/pgbackrest.conf:ro" \
    "$IMAGE" postgres -c listen_addresses=127.0.0.1 -c port=5432 \
    -c archive_mode=on -c "archive_command=pgbackrest --stanza=brixa archive-push %p" -c archive_timeout=60 > /dev/null
  # The entrypoint starts the server once to make the database, then again: wait for the second.
  for _ in $(seq 60); do
    if docker exec "$RUN" pg_isready -q -h 127.0.0.1 -U hospital -d hospital 2> /dev/null; then return; fi
    sleep 1
  done
  docker logs "$RUN" >&2
  echo "The database did not start." >&2
  exit 1
}
sql() { docker exec -u postgres "$RUN" psql -qtAX -U hospital -d hospital -c "$1"; }
backrest() { docker exec -u postgres "$RUN" pgbackrest --stanza=brixa "$@"; }

docker volume create "$RUN-repo" > /dev/null
# The repository folder belongs to postgres, as it would on a fresh volume.
docker run --rm -v "$RUN-repo:/var/lib/pgbackrest" "$IMAGE" chown postgres:postgres /var/lib/pgbackrest

start
backrest stanza-create
backrest check
backrest --type=full backup
echo "A full backup taken."

sql "create table drill (what text)"
sql "insert into drill values ('before')"
sleep 2
TARGET=$(sql "select now()")
sleep 2
sql "insert into drill values ('after')"
# Closes the WAL segment and waits until it is archived.
backrest check
echo "Two rows written, the restore point between them: $TARGET"

docker stop "$RUN" > /dev/null
docker rm "$RUN" > /dev/null
docker run --rm -u postgres \
  -v "$RUN-data:/var/lib/postgresql/data" -v "$RUN-repo:/var/lib/pgbackrest" \
  -v "$CONF/pgbackrest.conf:/etc/pgbackrest.conf:ro" \
  "$IMAGE" pgbackrest --stanza=brixa --delta --type=time "--target=$TARGET" --target-action=promote restore
echo "Restored to $TARGET."

start
# It answers while still replaying the archive: wait until it is promoted.
for _ in $(seq 60); do
  [[ $(sql "select pg_is_in_recovery()") == f ]] && break
  sleep 1
done
if [[ $(sql "select pg_is_in_recovery()") != f ]]; then
  echo "FAILED: the restored database was not promoted within a minute." >&2
  exit 1
fi
ROWS=$(sql "select string_agg(what, ',' order by what) from drill")
if [[ "$ROWS" != "before" ]]; then
  echo "FAILED: after the restore the table holds '$ROWS', not 'before' alone." >&2
  exit 1
fi
# Archiving carries on after the restore, on a new timeline.
backrest check
echo "PASSED: the row written before the restore point is there, the one after it is not, and archiving goes on."
