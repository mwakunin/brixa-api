#!/usr/bin/env bash
# Starts a throwaway single-node Garage, the S3-compatible store a server of
# its own uses (docs/deployment.md §6), for storage-s3.store.test.ts. Prints
# the TEST_S3_* settings for the suite, as lines for an env file or
# $GITHUB_ENV:
#
#   scripts/garage-test.sh >> "$GITHUB_ENV"     # CI
#   set -a; source <(scripts/garage-test.sh); set +a; pnpm test run storage-s3   # by hand
#
# Its data lives in the container's memory: `docker rm -f brixa-garage-test`
# removes it all.
set -euo pipefail

IMAGE="dxflrs/garage:v2.1.0"
NAME="brixa-garage-test"
PORT="${GARAGE_TEST_PORT:-3990}"
CONFIG="$(mktemp)"

cat > "$CONFIG" <<TOML
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "garage"
api_bind_addr = "[::]:3900"
TOML
chmod 644 "$CONFIG"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:3900" -v "$CONFIG:/etc/garage.toml:ro" --tmpfs /var/lib/garage "$IMAGE" >/dev/null

garage() { docker exec "$NAME" /garage "$@" 2>/dev/null; }

for _ in $(seq 1 30); do
  node=$(garage status | awk '/127.0.0.1:3901/ {print $1}') && [ -n "$node" ] && break
  sleep 1
done
[ -n "${node:-}" ] || { echo "Garage did not start" >&2; exit 1; }

garage layout assign -z dc1 -c 1G "$node" >/dev/null
garage layout apply --version 1 >/dev/null
garage bucket create brixa-test >/dev/null
key=$(garage key create brixa-test-key)
garage bucket allow --read --write --owner brixa-test --key brixa-test-key >/dev/null

echo "TEST_S3_ENDPOINT=http://127.0.0.1:$PORT"
echo "TEST_S3_REGION=garage"
echo "TEST_S3_BUCKET=brixa-test"
echo "TEST_S3_ACCESS_KEY_ID=$(awk -F': *' '/Key ID/ {print $2}' <<< "$key")"
echo "TEST_S3_SECRET_ACCESS_KEY=$(awk -F': *' '/Secret key/ {print $2}' <<< "$key")"
