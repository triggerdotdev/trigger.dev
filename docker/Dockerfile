ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
# OS security patches come from apt, not from the node image, and the node image
# rarely changes. Without a changing input the upgrade layers below stay cached
# for months and ship known-fixed CVEs. Every workflow that publishes this image
# sets this to the build timestamp so those layers rebuild on each publish. A
# local `docker build` or compose build leaves it unset and caches as usual.
# The runner stage refreshes its packages the same way with apk or dnf, when its
# base has one of those.
ARG PACKAGES_REFRESH=unset
# The image the runner stage, and so the published image, starts from: Debian 13.
# The build stages stay on NODE_IMAGE; keep the two on the same Node version.
# Any image with Node.js 24 and apt, apk or dnf can be passed here to build the
# webapp on another base; docker/runner/setup.sh lists what the runtime needs
# from it. The published `-alpine` image is this Dockerfile built with
# RUNNER_IMAGE=alpine-runner-base (the stage below).
ARG RUNNER_IMAGE=node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

FROM golang:1.26.11-alpine@sha256:ae52b5bc6ed045a9ed26ab03dc19327a802a9cc9aa8b27ed57f5c6b60579b0bb AS goose_builder
RUN go install github.com/pressly/goose/v3/cmd/goose@v3.30.0

# The base of the published `-alpine` image. Only pulled when RUNNER_IMAGE names it.
FROM node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS alpine-runner-base

# Prisma's engines for the runner stage's platform, for a build that cannot reach Prisma's
# download host: `--build-context prisma-engines=<directory>` replaces this empty stage. See
# docker/runner/prisma-engines.cjs.
FROM scratch AS prisma-engines

FROM ${NODE_IMAGE} AS pruner

WORKDIR /triggerdotdev

COPY --chown=node:node . .
RUN TURBO_VERSION="$(sed -n 's/^  turbo@\([0-9][^:]*\):$/\1/p' pnpm-lock.yaml | sort -u)"; \
    case "$TURBO_VERSION" in ""|*[!0-9A-Za-z.-]*) echo "expected one turbo version in pnpm-lock.yaml, got: '$TURBO_VERSION'" >&2; exit 1;; esac; \
    npx -q "turbo@${TURBO_VERSION}" prune --scope=webapp --docker
RUN find . -name "node_modules" -type d -prune -exec rm -rf '{}' +

# Base strategy to have layer caching
FROM ${NODE_IMAGE} AS base
ARG PACKAGES_REFRESH
RUN echo "package refresh ${PACKAGES_REFRESH}" && apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends openssl dumb-init && rm -rf /var/lib/apt/lists/*
WORKDIR /triggerdotdev
COPY --chown=node:node .gitignore .gitignore
COPY --from=pruner --chown=node:node /triggerdotdev/out/json/ .
COPY --from=pruner --chown=node:node /triggerdotdev/out/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=pruner --chown=node:node /triggerdotdev/out/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --chown=node:node patches ./patches

## Dev deps
FROM base AS dev-deps
WORKDIR /triggerdotdev
# Corepack is used to install pnpm with the exact version from packageManager
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate
ENV NODE_ENV=development
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --no-frozen-lockfile
# Generate Prisma client here where all deps are installed
COPY --from=pruner --chown=node:node /triggerdotdev/internal-packages/database/prisma/schema.prisma /triggerdotdev/internal-packages/database/prisma/schema.prisma
RUN pnpx prisma@6.14.0 generate --schema /triggerdotdev/internal-packages/database/prisma/schema.prisma
COPY --from=pruner --chown=node:node /triggerdotdev/internal-packages/run-ops-database/prisma/schema.prisma /triggerdotdev/internal-packages/run-ops-database/prisma/schema.prisma
RUN pnpx prisma@6.14.0 generate --schema /triggerdotdev/internal-packages/run-ops-database/prisma/schema.prisma
COPY --from=pruner --chown=node:node /triggerdotdev/internal-packages/run-archive-database/prisma/schema.prisma /triggerdotdev/internal-packages/run-archive-database/prisma/schema.prisma
RUN pnpx prisma@6.14.0 generate --schema /triggerdotdev/internal-packages/run-archive-database/prisma/schema.prisma

## Production deps
FROM base AS production-deps
WORKDIR /triggerdotdev
# Corepack is used to install pnpm with the exact version from packageManager
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate
ENV NODE_ENV=production
# Install for the webapp and the workspace packages it depends on in production, not for every
# project `turbo prune` keeps. Prune also keeps projects that are only reachable through a
# devDependency (the CLI, the build tooling, the test helpers), and a plain `--prod` install
# would bring their production dependencies into the image, where nothing runs them.
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --prod --no-frozen-lockfile --filter-prod "webapp..."
# TypeScript's compiler is a native binary in a per-platform package. It is here only because
# Prisma, Remix and class-variance-authority declare `typescript` as an optional peer; nothing in
# the image compiles TypeScript (the Prisma CLI reads the version from the `typescript` package
# itself, which stays). Remove the binary's package and the links that point at it.
RUN rm -rf node_modules/.pnpm/@typescript+typescript-* && \
    find node_modules/.pnpm -maxdepth 4 -type l -path '*/node_modules/@typescript/typescript-*' -delete

## Builder (builds the webapp)
FROM base AS builder
# This is needed for the sentry-cli binary while building the webapp
ARG PACKAGES_REFRESH
RUN echo "package refresh ${PACKAGES_REFRESH}" && apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends openssl dumb-init ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /triggerdotdev
# Corepack is used to install pnpm with the exact version from packageManager
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

ARG SENTRY_RELEASE
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SKIP_SENTRY_SOURCEMAP_UPLOAD
ENV SENTRY_RELEASE=${SENTRY_RELEASE} \
    SENTRY_ORG=${SENTRY_ORG} \
    SENTRY_PROJECT=${SENTRY_PROJECT} \
    SKIP_SENTRY_SOURCEMAP_UPLOAD=${SKIP_SENTRY_SOURCEMAP_UPLOAD}

# Goose and schemas
COPY --from=goose_builder /go/bin/goose /usr/local/bin/goose
RUN chmod +x /usr/local/bin/goose
COPY --chown=node:node internal-packages/clickhouse/schema /triggerdotdev/internal-packages/clickhouse/schema

COPY --from=pruner --chown=node:node /triggerdotdev/out/full/ .
COPY --from=dev-deps --chown=node:node /triggerdotdev/ .
COPY --chown=node:node turbo.json turbo.json
COPY --chown=node:node docker/scripts ./scripts
RUN chmod +x ./scripts/wait-for-it.sh
RUN chmod +x ./scripts/entrypoint.sh
COPY --chown=node:node .configs/tsconfig.base.json .configs/tsconfig.base.json
COPY --chown=node:node scripts/updateVersion.ts scripts/updateVersion.ts
COPY --chown=node:node scripts/bundleSdkDocs.ts scripts/bundleSdkDocs.ts
COPY --chown=node:node scripts/retry-prisma-generate.mjs scripts/retry-prisma-generate.mjs
RUN pnpm run generate
RUN --mount=type=secret,id=sentry_auth_token \
    SENTRY_AUTH_TOKEN=$(cat /run/secrets/sentry_auth_token) \
    pnpm run build --filter=webapp...

# Runner
FROM ${RUNNER_IMAGE} AS runner
ARG PACKAGES_REFRESH
# Some base images default to another user. The setup needs root; the image ends as `node`.
USER root
# The operating system side of the image, on whichever base RUNNER_IMAGE is: package upgrades, nc,
# dumb-init, the `node` user (uid 1000), and the distrust of the roots that chain to the
# compromised eMudhra intermediates (Oct 2026) in the system trust store. distrust-cas.cjs does the
# same for Node's bundled roots. The scripts are mounted for this step and are not in the image.
RUN --mount=type=bind,source=docker/runner/setup.sh,target=/mnt/setup.sh \
    --mount=type=bind,source=docker/runner/ca-bundle-distrust.cjs,target=/mnt/ca-bundle-distrust.cjs \
    --mount=type=bind,source=docker/scripts/distrust-cas.cjs,target=/mnt/distrust-cas.cjs \
    --mount=type=bind,from=base,source=/usr/bin/dumb-init,target=/mnt/dumb-init \
    echo "package refresh ${PACKAGES_REFRESH}" && sh /mnt/setup.sh
WORKDIR /triggerdotdev
ENV NODE_ENV=production
ENV NODE_OPTIONS=--require=/triggerdotdev/scripts/distrust-cas.cjs

COPY --from=pruner --chown=node:node /triggerdotdev/out/full/ .
COPY --from=production-deps --chown=node:node /triggerdotdev .
# Copy generated Prisma client from dev-deps
COPY --from=dev-deps --chown=node:node /triggerdotdev/internal-packages/database/generated ./internal-packages/database/generated
# Run-ops Prisma client (query engine + client). Only constructed when the split is enabled,
# but the image must carry it so a split-on deployment doesn't hit a missing query engine.
COPY --from=dev-deps --chown=node:node /triggerdotdev/internal-packages/run-ops-database/generated ./internal-packages/run-ops-database/generated
COPY --from=dev-deps --chown=node:node /triggerdotdev/internal-packages/run-archive-database/generated ./internal-packages/run-archive-database/generated
# These workspace packages stay external to the Vite SSR bundle, so their
# built entry points must ship in the image (core is the sdk's runtime dep).
COPY --from=builder --chown=node:node /triggerdotdev/internal-packages/database/dist ./internal-packages/database/dist
COPY --from=builder --chown=node:node /triggerdotdev/internal-packages/run-ops-database/dist ./internal-packages/run-ops-database/dist
COPY --from=builder --chown=node:node /triggerdotdev/internal-packages/run-archive-database/dist ./internal-packages/run-archive-database/dist
COPY --from=builder --chown=node:node /triggerdotdev/packages/trigger-sdk/dist ./packages/trigger-sdk/dist
COPY --from=builder --chown=node:node /triggerdotdev/packages/core/dist ./packages/core/dist
COPY --from=builder --chown=node:node /triggerdotdev/apps/webapp/build/server.js ./apps/webapp/build/server.js
COPY --from=builder --chown=node:node /triggerdotdev/apps/webapp/build ./apps/webapp/build
COPY --from=builder --chown=node:node /triggerdotdev/apps/webapp/public ./apps/webapp/public
COPY --from=builder --chown=node:node /triggerdotdev/scripts ./scripts

# Goose and schemas
COPY --from=builder /usr/local/bin/goose /usr/local/bin/goose
COPY --from=builder --chown=node:node /triggerdotdev/internal-packages/clickhouse/schema /triggerdotdev/internal-packages/clickhouse/schema

# Build info
ARG BUILD_APP_VERSION
ARG BUILD_GIT_SHA
ARG BUILD_GIT_REF_NAME
ARG BUILD_TIMESTAMP_SECONDS
ARG BUILD_TIMESTAMP_RFC3339
ENV BUILD_APP_VERSION=${BUILD_APP_VERSION} \
    BUILD_GIT_SHA=${BUILD_GIT_SHA} \
    BUILD_GIT_REF_NAME=${BUILD_GIT_REF_NAME} \
    BUILD_TIMESTAMP_SECONDS=${BUILD_TIMESTAMP_SECONDS}

LABEL org.opencontainers.image.source="https://github.com/triggerdotdev/trigger.dev" \
      org.opencontainers.image.revision="${BUILD_GIT_SHA}" \
      org.opencontainers.image.version="${BUILD_APP_VERSION}" \
      org.opencontainers.image.created="${BUILD_TIMESTAMP_RFC3339}"

EXPOSE 3000

# The image carries no package manager: the entrypoint and the server run on node alone,
# and scripts/migrate.sh runs the database migrations. Build stages keep theirs. The `pnpm` left on
# the PATH is a stand-in that accepts only the migration commands earlier images ran through pnpm.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    /usr/local/bin/pnpm /usr/local/bin/pnpx && \
    mkdir -p /usr/local/bin && ln -s /triggerdotdev/scripts/pnpm-shim.sh /usr/local/bin/pnpm

USER node

# Prisma's engines for the platform this stage is built on. The build stages bring Debian's, so on
# the default base this only checks them. On another platform (Alpine, Red Hat) the engines are
# taken from the prisma-engines build context, or downloaded by Prisma's install script (from
# PRISMA_ENGINES_MIRROR when set), and the build fails if they are missing or do not load.
ARG PRISMA_ENGINES_MIRROR
RUN --mount=type=bind,source=docker/runner/prisma-engines.cjs,target=/mnt/prisma-engines.cjs \
    --mount=type=bind,from=prisma-engines,target=/mnt/prisma-engines \
    node /mnt/prisma-engines.cjs

# The migration lock (scripts/migration-lock.mjs) loads its Postgres client from the dashboard
# agent's package. Without the client a container still starts, but migrates without the lock, so
# a missing client fails the build here.
RUN node --input-type=module -e "(await import('/triggerdotdev/scripts/migration-lock.mjs')).loadPostgresClient()"

CMD ["./scripts/entrypoint.sh"]