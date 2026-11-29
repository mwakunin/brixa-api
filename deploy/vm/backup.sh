#!/usr/bin/env bash
# Nightly backup of a server of its own (docs/deployment.md §6, "Backups"):
# the database as a pg_dump, and the patient files, both copied off this VM
# to a second location in Kenya with rclone. Run from brixa-backup.timer.
#
# Needs rclone, with two remotes set up in /root/.config/rclone/rclone.conf:
#   garage    this VM's Garage (S3, http://127.0.0.1:3900), with a read key
#   offsite   a `crypt` remote over the second location's S3-compatible
#             bucket, so what leaves this VM is encrypted. Its two passwords
#             are kept with the other secrets: without them, no backup reads.
set -euo pipefail

COMPOSE=(docker compose --env-file /etc/brixa/compose.env -f /opt/brixa/compose.yaml)
DIR=/var/backups/brixa
KEEP_DAYS=14
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

install -d -m 700 "$DIR"
# A dump cut short is never kept, nor copied off: this run's goes when it
# ends, and one a power cut left goes now (systemd runs one backup at a time).
find "$DIR" -name 'hospital-*.dump.part' -delete
trap 'rm -f "$DIR/hospital-$STAMP.dump.part"' EXIT

# The whole database, in pg_dump's custom format: restored with pg_restore.
"${COMPOSE[@]}" exec -T postgres pg_dump -U hospital -d hospital --format=custom > "$DIR/hospital-$STAMP.dump.part"
mv "$DIR/hospital-$STAMP.dump.part" "$DIR/hospital-$STAMP.dump"
find "$DIR" -name 'hospital-*.dump' -mtime +"$KEEP_DAYS" -delete

# Off this VM: the dumps, and the files as they are now. The bucket keeps no
# versions here, so the off-site copy's own versioning is what keeps history.
rclone sync "$DIR" offsite:brixa-backups/database --include 'hospital-*.dump'
rclone sync garage:brixa-files offsite:brixa-backups/files

echo "Backup $STAMP done."
