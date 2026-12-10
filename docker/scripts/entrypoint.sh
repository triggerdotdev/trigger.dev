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
# legacy run-ops database, the run-ops shards, the archive, the dashboard agent and ClickHouse,
# each with its SKIP_*_MIGRATIONS switch. It holds one lock for the whole run, so containers that start together
# migrate one after another, and it opens no connection when every step is skipped.
#
# The container's stop signal arrives here, at PID 1, where a shell with no trap ignores it. Pass
# it on to the migration step, which ends at once while it waits for the lock and finishes the
# migration it is in the middle of. Then exit and do not start the server.
stop_requested=0
trap 'stop_requested=1; kill -TERM "$migrate_pid" 2>/dev/null || true' TERM INT HUP
scripts/migrate.sh &
migrate_pid=$!
migrate_status=0
wait "$migrate_pid" || migrate_status=$?
# A signal ends `wait` early, so wait again until the step is over.
while [ "$stop_requested" = "1" ] && kill -0 "$migrate_pid" 2>/dev/null; do
  wait "$migrate_pid" || true
done
trap 'exit 143' TERM INT HUP
if [ "$stop_requested" = "1" ]; then
  exit 143
fi
if [ "$migrate_status" != "0" ]; then
  exit "$migrate_status"
fi

cd /triggerdotdev/apps/webapp


# Decide how much old-space memory Node should get.
# Use $NODE_MAX_OLD_SPACE_SIZE if it’s set; otherwise fall back to 8192.
MAX_OLD_SPACE_SIZE="${NODE_MAX_OLD_SPACE_SIZE:-8192}"

echo "Setting max old space size to ${MAX_OLD_SPACE_SIZE}"

NODE_PATH='/triggerdotdev/node_modules/.pnpm/node_modules' exec dumb-init node --max-old-space-size=${MAX_OLD_SPACE_SIZE} ./build/server.js

