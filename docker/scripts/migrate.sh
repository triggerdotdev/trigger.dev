#!/bin/sh
# Runs the database migrations with what the image already has (node and each package's own
# dependencies), so the image needs no package manager.
#
# Usage:
#   scripts/migrate.sh                              every migration step, then exit
#   scripts/migrate.sh <package> [deploy|status]    one package's migrations, or their status
#
# With no arguments this runs what a container runs at start: the main database, the run-ops
# database, the legacy run-ops database, the run-ops shards, the dashboard agent and ClickHouse,
# each only when it is configured and its SKIP_*_MIGRATIONS variable is not "1". The entrypoint
# calls it that way, and it is also the command for running migrations as a separate job (a
# one-shot compose service, an init container or a Helm hook) while the webapp containers start
# with every SKIP_*_MIGRATIONS variable set.
#
# The one-package form does what the package's `db:migrate:deploy` or `db:migrate:status` script
# does. The image's `pnpm` stand-in calls it for the migration commands earlier images ran through
# pnpm.
#
# Tracing (`set -x`) is never turned on here: connection strings are passed through the
# environment and an assignment under tracing would print them.
set -e

root="$(cd "$(dirname "$0")/.." && pwd)"

# A NODE_OPTIONS set at deploy time replaces the image's, so keep the CA distrust preload on it.
# The entrypoint does the same; this covers the script being run on its own.
case " ${NODE_OPTIONS:-} " in
  *" --require=$root/scripts/distrust-cas.cjs "*) ;;
  *) export NODE_OPTIONS="--require=$root/scripts/distrust-cas.cjs${NODE_OPTIONS:+ $NODE_OPTIONS}" ;;
esac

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

  if [ "$SKIP_DASHBOARD_AGENT_MIGRATIONS" != "1" ]; then
    echo "Running dashboard agent migrations"
    migrate_package @internal/dashboard-agent-db deploy
    echo "Dashboard agent migrations done"
  else
    echo "SKIP_DASHBOARD_AGENT_MIGRATIONS=1, skipping dashboard agent migrations."
  fi

  if [ -n "$CLICKHOUSE_URL" ] && [ "$SKIP_CLICKHOUSE_MIGRATIONS" != "1" ]; then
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

case "$package" in
  @trigger.dev/database | @internal/run-ops-database | @internal/dashboard-agent-db) ;;
  *)
    echo "migrate.sh: unknown package '$package' (expected @trigger.dev/database, @internal/run-ops-database or @internal/dashboard-agent-db)" >&2
    exit 2
    ;;
esac

exec_package "$package" "$action"
