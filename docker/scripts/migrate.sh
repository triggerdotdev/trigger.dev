#!/bin/sh
# Runs the database migrations with what the image already has (node and each package's own
# dependencies), so the image needs no package manager.
#
# Usage:
#   scripts/migrate.sh                              every migration step, then exit
#   scripts/migrate.sh <package> [deploy|status]    one package's migrations, or their status
#
# With no arguments this runs what a container runs at start: the main database, the run-ops
# database, the legacy run-ops database, the run-ops shards, the archive, the dashboard agent and
# ClickHouse, each only when it is configured and its SKIP_*_MIGRATIONS variable is not "1" (the
# archive goes by SKIP_RUN_OPS_MIGRATIONS). The entrypoint calls it that way, and it is also the
# command for running migrations as a separate job (a one-shot compose service, an init container
# or a Helm hook) while the webapp containers start with every SKIP_*_MIGRATIONS variable set.
#
# The one-package form does what the package's `db:migrate:deploy` or `db:migrate:status` script
# does. The image's `pnpm` stand-in calls it for the migration commands earlier images ran through
# pnpm.
#
# Everything that changes a database runs under the migration lock (scripts/migration-lock.mjs):
# one Postgres advisory lock, taken on the main database, held for the whole run. Containers that
# start together, and a job that starts next to them, migrate one after another. Nothing takes the
# lock when there is nothing to run, and `status` never does.
#
#   MIGRATION_LOCK_TIMEOUT_SECONDS   how long to wait for the lock before exiting 75 (default 3600)
#   MIGRATION_LOCK_DISABLED=1        run without the lock
#
# A stop signal (SIGTERM, SIGINT, SIGHUP) while the script waits for the lock ends the wait at
# once: nothing is running yet. After that it depends on the form:
#
#   no arguments   the migration step that is running is not interrupted: a migration that is
#                  stopped half way stays recorded as failed, and Prisma then refuses every later
#                  run (P3009). The shell acts on the signal when the step ends, and starts no
#                  other step. The container's grace period is the limit.
#   one package    the signal ends the migrator at once, and the lock is released. A caller that
#                  puts a time limit on the command (`timeout 600 pnpm ...`) gets that limit.
#
# Tracing (`set -x`) is never turned on here: connection strings are passed through the
# environment and an assignment under tracing would print them.
set -e

root="$(cd "$(dirname "$0")/.." && pwd)"
self="$root/scripts/$(basename "$0")"

# A NODE_OPTIONS set at deploy time replaces the image's, so keep the CA distrust preload on it.
# The entrypoint does the same; this covers the script being run on its own.
case " ${NODE_OPTIONS:-} " in
  *" --require=$root/scripts/distrust-cas.cjs "*) ;;
  *) export NODE_OPTIONS="--require=$root/scripts/distrust-cas.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}" ;;
esac

# Set to 1 by the trap that the no-argument form installs.
stop_requested=0

stop_if_requested() {
  if [ "$stop_requested" = "1" ]; then
    echo "Stop requested, not starting the next migration step."
    exit 143
  fi
}

# Set by this script when it starts itself again under the lock.
lock_held=0
if [ "$1" = "--lock-held" ]; then
  lock_held=1
  shift
fi

# Runs this script again under the lock, unless the lock is already held or turned off. The lock
# connection goes to the first variable in $1 that is set. With finish_step set, the lock script
# says in the log that a stop signal waits for the step that is running.
finish_step=
under_lock() {
  url_from="$1"
  shift
  if [ "$lock_held" = "1" ] || [ "$MIGRATION_LOCK_DISABLED" = "1" ]; then
    return 0
  fi
  exec node "$root/scripts/migration-lock.mjs" --url-from "$url_from" ${finish_step:+--finish-step} -- sh "$self" --lock-held "$@"
}

# One package's migrations, the way its `db:migrate:deploy` or `db:migrate:status` script runs
# them: from the package directory, with the package's node_modules/.bin on the PATH, which is
# where those scripts find the Prisma CLI. Connection settings come from the environment. The
# migrator replaces the shell, so a signal sent to this script reaches it.
exec_package() {
  case "$1" in
    @trigger.dev/database)
      cd "$root/internal-packages/database"
      PATH="$PWD/node_modules/.bin:$PATH"
      export PATH
      exec prisma migrate "$2"
      ;;
    @internal/run-ops-database)
      cd "$root/internal-packages/run-ops-database"
      PATH="$PWD/node_modules/.bin:$PATH"
      export PATH
      exec node scripts/migrate.mjs "$2"
      ;;
    @internal/run-archive-database)
      cd "$root/internal-packages/run-archive-database"
      PATH="$PWD/node_modules/.bin:$PATH"
      export PATH
      exec node scripts/migrate.mjs "$2"
      ;;
    @internal/dashboard-agent-db)
      cd "$root/internal-packages/dashboard-agent-db"
      if [ "$2" = "status" ]; then
        exec node migrate-status.mjs
      fi
      exec node migrate.mjs
      ;;
  esac
}

# The same in a subshell, so the script goes on after it and the directory and PATH changes end
# with it.
migrate_package() (
  exec_package "$@"
)

# 0 when a no-argument run would migrate something.
anything_to_migrate() {
  [ "$SKIP_POSTGRES_MIGRATIONS" != "1" ] && return 0
  [ -n "$RUN_OPS_DATABASE_URL" ] && [ "$SKIP_RUN_OPS_MIGRATIONS" != "1" ] && return 0
  [ -n "$RUN_OPS_LEGACY_DIRECT_URL" ] && [ "$SKIP_RUN_OPS_LEGACY_MIGRATIONS" != "1" ] && return 0
  [ -n "$RUN_OPS_SHARDS" ] && [ "$SKIP_RUN_OPS_SHARD_MIGRATIONS" != "1" ] && return 0
  [ -n "$RUN_ARCHIVE_DATABASE_URL" ] && [ "$SKIP_RUN_OPS_MIGRATIONS" != "1" ] && return 0
  [ "$SKIP_DASHBOARD_AGENT_MIGRATIONS" != "1" ] && return 0
  [ -n "$CLICKHOUSE_URL" ] && [ "$SKIP_CLICKHOUSE_MIGRATIONS" != "1" ] && return 0
  return 1
}

migrate_everything() {
  if [ "$SKIP_POSTGRES_MIGRATIONS" != "1" ]; then
    echo "Running prisma migrations"
    migrate_package @trigger.dev/database deploy
    echo "Prisma migrations done"
  else
    echo "SKIP_POSTGRES_MIGRATIONS=1, skipping Postgres migrations."
  fi

  # Run-ops split: migrate the dedicated NEW run-ops database only when it is configured. Single-DB
  # installs never set the URL, so this is a no-op there.
  if [ -n "$RUN_OPS_DATABASE_URL" ]; then
    if [ "$SKIP_RUN_OPS_MIGRATIONS" != "1" ]; then
      stop_if_requested
      echo "Running run-ops migrations"
      migrate_package @internal/run-ops-database deploy
      echo "Run-ops migrations done"
    else
      echo "SKIP_RUN_OPS_MIGRATIONS=1, skipping run-ops migrations."
    fi
  else
    echo "RUN_OPS_DATABASE_URL not set, skipping run-ops migrations."
  fi

  # Run-ops split: keep the legacy runs DB's schema current by applying the full
  # @trigger.dev/database migrations to it too, pointed at its direct (non-pooled) URL. Only runs
  # when that URL is configured; installs that never set it skip this entirely.
  if [ -n "$RUN_OPS_LEGACY_DIRECT_URL" ]; then
    if [ "$SKIP_RUN_OPS_LEGACY_MIGRATIONS" != "1" ]; then
      stop_if_requested
      echo "Running legacy run-ops migrations"
      # A subshell, so the main database's URLs are back for the steps after this one.
      (
        DATABASE_URL="$RUN_OPS_LEGACY_DIRECT_URL"
        DIRECT_URL="$RUN_OPS_LEGACY_DIRECT_URL"
        export DATABASE_URL DIRECT_URL
        migrate_package @trigger.dev/database deploy
      )
      echo "Legacy run-ops migrations done"
    else
      echo "SKIP_RUN_OPS_LEGACY_MIGRATIONS=1, skipping legacy run-ops migrations."
    fi
  else
    echo "RUN_OPS_LEGACY_DIRECT_URL not set, skipping legacy run-ops migrations."
  fi

  # Run-ops shards: migrate every gen-2 shard that owns its own database. Each shard runs the
  # identical schema, so this is the existing run-ops migrations against a new DSN. An aliased
  # shard is skipped by the DSN script: it IS its target's database. Installs that never set
  # RUN_OPS_SHARDS skip this entirely.
  if [ -n "$RUN_OPS_SHARDS" ]; then
    if [ "$SKIP_RUN_OPS_SHARD_MIGRATIONS" != "1" ]; then
      stop_if_requested
      echo "Running run-ops shard migrations"
      # A malformed descriptor exits 1 here, so the run stops before it migrates any shard.
      shard_dsns=$(node "$root/scripts/runOpsShardDsns.mjs")
      # A `for` loop and NOT `... | while read`: a pipeline subshell would swallow a failed
      # migration on any iteration but the last. Here `set -e` stops the run on the first shard
      # that fails. The whole loop runs in a subshell, so the shard URLs, IFS and `set -f` need no
      # restore and cannot leak into the rest of the script. IFS is newline-only so a DSN is never
      # split on other whitespace, and `set -f` stops a DSN query string (it holds `?`) from
      # acting as a glob.
      (
        IFS='
'
        set -f
        for shard_dsn in $shard_dsns; do
          RUN_OPS_DATABASE_URL="$shard_dsn"
          DIRECT_URL="$shard_dsn"
          export RUN_OPS_DATABASE_URL DIRECT_URL
          migrate_package @internal/run-ops-database deploy
        done
      )
      echo "Run-ops shard migrations done"
    else
      echo "SKIP_RUN_OPS_SHARD_MIGRATIONS=1, skipping run-ops shard migrations."
    fi
  else
    echo "RUN_OPS_SHARDS not set, skipping run-ops shard migrations."
  fi

  # Archive: migrate the archive database (completed runs) only when it is configured. Installs
  # that never set the URL skip this entirely. It shares the run-ops skip setting.
  if [ -n "$RUN_ARCHIVE_DATABASE_URL" ]; then
    if [ "$SKIP_RUN_OPS_MIGRATIONS" != "1" ]; then
      stop_if_requested
      echo "Running archive migrations"
      migrate_package @internal/run-archive-database deploy
      echo "Archive migrations done"
    else
      echo "SKIP_RUN_OPS_MIGRATIONS=1, skipping archive migrations."
    fi
  else
    echo "RUN_ARCHIVE_DATABASE_URL not set, skipping archive migrations."
  fi

  if [ "$SKIP_DASHBOARD_AGENT_MIGRATIONS" != "1" ]; then
    stop_if_requested
    echo "Running dashboard agent migrations"
    migrate_package @internal/dashboard-agent-db deploy
    echo "Dashboard agent migrations done"
  else
    echo "SKIP_DASHBOARD_AGENT_MIGRATIONS=1, skipping dashboard agent migrations."
  fi

  if [ -n "$CLICKHOUSE_URL" ] && [ "$SKIP_CLICKHOUSE_MIGRATIONS" != "1" ]; then
    stop_if_requested
    echo "Running ClickHouse migrations..."
    export GOOSE_DRIVER=clickhouse

    # Ensure secure=true is in the connection string
    if echo "$CLICKHOUSE_URL" | grep -q "secure="; then
      # secure parameter already exists, use as is
      export GOOSE_DBSTRING="$CLICKHOUSE_URL"
    elif echo "$CLICKHOUSE_URL" | grep -q "?"; then
      # URL has query parameters, append secure=true
      export GOOSE_DBSTRING="${CLICKHOUSE_URL}&secure=true"
    else
      # URL has no query parameters, add secure=true
      export GOOSE_DBSTRING="${CLICKHOUSE_URL}?secure=true"
    fi

    export GOOSE_MIGRATION_DIR="$root/internal-packages/clickhouse/schema"
    /usr/local/bin/goose up
    echo "ClickHouse migrations complete."
  elif [ "$SKIP_CLICKHOUSE_MIGRATIONS" = "1" ]; then
    echo "SKIP_CLICKHOUSE_MIGRATIONS=1, skipping ClickHouse migrations."
  else
    echo "CLICKHOUSE_URL not set, skipping ClickHouse migrations."
  fi
}

if [ "$#" -eq 0 ]; then
  if anything_to_migrate; then
    finish_step=1
    under_lock DIRECT_URL,DATABASE_URL
  fi
  trap 'stop_requested=1' TERM INT HUP
  migrate_everything
  exit 0
fi

package="$1"
action="${2:-deploy}"

case "$action" in
  deploy | status) ;;
  *)
    echo "migrate.sh: unknown action '$action' (expected deploy or status)" >&2
    exit 2
    ;;
esac

# The lock goes to the main database when this environment has one, so a single package migrated
# on its own still waits for containers that are migrating everything. Otherwise it goes to the
# database the package migrates.
case "$package" in
  @trigger.dev/database)
    lock_url_from=DIRECT_URL,DATABASE_URL
    ;;
  @internal/run-ops-database)
    lock_url_from=DIRECT_URL,DATABASE_URL,RUN_OPS_DATABASE_URL
    ;;
  @internal/run-archive-database)
    lock_url_from=DIRECT_URL,DATABASE_URL,RUN_ARCHIVE_DATABASE_URL
    ;;
  @internal/dashboard-agent-db)
    lock_url_from=DIRECT_URL,DATABASE_URL,DASHBOARD_AGENT_DIRECT_URL,DASHBOARD_AGENT_DATABASE_URL
    ;;
  *)
    echo "migrate.sh: unknown package '$package' (expected @trigger.dev/database, @internal/run-ops-database, @internal/run-archive-database or @internal/dashboard-agent-db)" >&2
    exit 2
    ;;
esac

if [ "$action" = "deploy" ]; then
  under_lock "$lock_url_from" "$package" "$action"
fi
exec_package "$package" "$action"
