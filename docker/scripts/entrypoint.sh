#!/bin/sh
set -xe

# A NODE_OPTIONS set at deploy time replaces the image's, so keep the CA distrust preload on it.
case " ${NODE_OPTIONS:-} " in
  *" --require=/triggerdotdev/scripts/distrust-cas.cjs "*) ;;
  *) export NODE_OPTIONS="--require=/triggerdotdev/scripts/distrust-cas.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}" ;;
esac

if [ -n "$DATABASE_HOST" ]; then
  scripts/wait-for-it.sh ${DATABASE_HOST} -- echo "database is up"
fi

# Every migration step runs in scripts/migrate.sh: the main database, the run-ops database, the
# legacy run-ops database, the run-ops shards, the dashboard agent and ClickHouse, each with its
# SKIP_*_MIGRATIONS switch. It never traces, so no connection string reaches the logs.
scripts/migrate.sh

cd /triggerdotdev/apps/webapp


# Decide how much old-space memory Node should get.
# Use $NODE_MAX_OLD_SPACE_SIZE if it’s set; otherwise fall back to 8192.
MAX_OLD_SPACE_SIZE="${NODE_MAX_OLD_SPACE_SIZE:-8192}"

echo "Setting max old space size to ${MAX_OLD_SPACE_SIZE}"

NODE_PATH='/triggerdotdev/node_modules/.pnpm/node_modules' exec dumb-init node --max-old-space-size=${MAX_OLD_SPACE_SIZE} ./build/server.js

