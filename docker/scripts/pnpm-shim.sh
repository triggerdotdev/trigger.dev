#!/bin/sh
# Installed as `pnpm` in the webapp image, which has no package manager.
#
# Earlier images ran database migrations through pnpm, and deployments that run them as a separate
# step still call those commands. This accepts exactly them and runs scripts/migrate.sh, the same
# script the entrypoint uses. Anything else is refused.
migrate=/triggerdotdev/scripts/migrate.sh

case "$*" in
  "--filter @trigger.dev/database db:migrate:deploy")
    exec "$migrate" @trigger.dev/database deploy
    ;;
  "--filter @trigger.dev/database exec prisma migrate status")
    exec "$migrate" @trigger.dev/database status
    ;;
  "--filter @internal/run-ops-database db:migrate:deploy")
    exec "$migrate" @internal/run-ops-database deploy
    ;;
  "--filter @internal/run-ops-database db:migrate:status")
    exec "$migrate" @internal/run-ops-database status
    ;;
  "--filter @internal/run-archive-database db:migrate:deploy")
    exec "$migrate" @internal/run-archive-database deploy
    ;;
  "--filter @internal/run-archive-database db:migrate:status")
    exec "$migrate" @internal/run-archive-database status
    ;;
  "--filter @internal/dashboard-agent-db db:migrate:deploy")
    exec "$migrate" @internal/dashboard-agent-db deploy
    ;;
  "--filter @internal/dashboard-agent-db db:migrate:status")
    exec "$migrate" @internal/dashboard-agent-db status
    ;;
esac

echo "pnpm is not included in this image. Run database migrations with: $migrate <package> [deploy|status]" >&2
exit 1
