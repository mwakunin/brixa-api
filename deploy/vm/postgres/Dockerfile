# PostgreSQL 16 with pgBackRest, for a server of its own (docs/deployment.md
# §6, "Backups"): every change to the database is archived off the VM as it
# is written, so a lost disk loses at most a minute, and the database can be
# restored to any moment.
#
# Debian, not Alpine: pgBackRest is packaged for it. A database is never moved
# between the two with its files, as their text collations differ: indexes on
# text would be silently wrong. Moving one is a dump and a restore.
FROM postgres:16-bookworm

# The image already reads PostgreSQL's own package repository, whose
# pgBackRest is current.
RUN apt-get update \
  && apt-get install -y --no-install-recommends pgbackrest \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o postgres -g postgres -m 750 /var/spool/pgbackrest /var/lib/pgbackrest \
  && pgbackrest version
