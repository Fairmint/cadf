#!/usr/bin/env bash
# Checks an image of the Dockerfile: `scripts/check-image.sh <image>`. It starts the example service (a
# demo feed, with no ledger), waits until Docker calls it healthy and it has published a snapshot, and
# validates the feed with the `cadf` in the image. node.yml checks every build with it, and publish.yml
# each image before it is pushed.
set -euo pipefail

image="$1"
name="cadf-check-$$"
port="${PORT:-8080}"
url="http://localhost:$port"
example=examples/publisher-service

cleanup() {
  docker logs "$name" 2>&1 | tail -50
  docker rm --force --volumes "$name" > /dev/null
}
# Before the start: a container whose port is taken is left behind, too.
trap cleanup EXIT

# GNU date, then the BSD one.
start="$(date -u -d '3 days ago' +%F 2> /dev/null || date -u -v-3d +%F)"
# Settle window 0: a snapshot is on the feed's pages as soon as it is published.
docker run --detach --name "$name" --publish "$port:$port" \
  --env CADF_METHODOLOGY="$example/methodology.json" \
  --env CADF_PROFILES="$example/profile.json" \
  --env CADF_SOURCES="$example/sources.mjs" \
  --env CADF_SETTLE_SECONDS=0 \
  --env CADF_PORT="$port" \
  --env CADF_BASE_URL="$url" \
  --env CADF_FEED_START="$start" \
  "$image" > /dev/null

# until_ok <what> <command...>: runs the command every second until it succeeds.
until_ok() {
  local what="$1"
  shift
  for _ in $(seq 90); do
    "$@" && return
    sleep 1
  done
  echo "::error::the image: $what" >&2
  return 1
}
healthy() { [ "$(docker inspect --format '{{.State.Health.Status}}' "$name")" = healthy ]; }
# The service listens before its first run has published anything: a few snapshots are due.
published() { [[ "$(curl -fsS "$url/status")" == *'"snapshots_behind":0'* ]]; }

until_ok "its health check does not pass" healthy
until_ok "the demo feed is not published" published
docker exec "$name" cadf validate "$url" --since start --min-items 3 --profile "$example/profile.json"
# What signs for a party of the publisher's own is in the image, with all it imports.
docker exec "$name" node -e 'import("/app/dist/canton/prepared-transaction.js").then(() => console.log("the party signer loads"))'
