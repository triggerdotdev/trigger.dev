import type { KnipConfig } from "knip";

export default {
  tags: ["-knipignore"],
  treatConfigHintsAsErrors: true,
  treatTagHintsAsErrors: true,
  workspaces: {
    ".": {
      entry: [
        "scripts/**/*.{js,mjs,cjs,ts,mts,cts}",
        // Browser helpers a skill loads into a page, not imported.
        ".claude/skills/**/*.js",
        "docker/scripts/distrust-cas.cjs",
        "docker/scripts/migration-lock.mjs",
        "docker/runner/*.cjs",
        "vitest.internal.config.ts",
        "vitest.internal-reports.config.mjs",
      ],
      // Analyze the shared hook config, not generated hooks that vary between checkouts.
      lefthook: { config: ["lefthook.yml"] },
      ignoreDependencies: process.env.CI ? ["eslint"] : ["eslint", "lefthook"],
      ignoreBinaries: ["infisical", "prisma"],
    },
    "apps/docs": {
      entry: [
        // MDX imports these by name: the provider through providerImportSource, the rest as globals.
        "components/mdx.tsx",
        "components/mintlify.tsx",
        // Read by path by the <SdkType> table generator.
        "lib/sdk-types/index.ts",
        // Run by path from scripts/check.mjs and the deploy workflows.
        "scripts/check-*.mjs",
      ],
      // Resolved by path for Twoslash hovers. `server-only`: Next resolves it to its own copy.
      ignoreDependencies: ["@trigger.dev/build", "@trigger.dev/react-hooks", "server-only"],
    },
    "apps/supervisor": {
      entry: ["vitest.*.config.ts"],
    },
    "apps/webapp": {
      entry: [
        "evalite.config.ts",
        "vitest.*.config.ts",
        "evals/**/*.eval.ts",
        "prisma/populate.ts",
        "seed*.{ts,mts}",
        "scripts/**/*.{js,mjs,cjs,ts,mts,cts}",
        "app/components/alerts/AlertMetricSparkline.tsx",
        "test/**/*.producer.ts",
        "test/bench/analyzeProfile.ts",
        "test/types/**/*.types.ts",
        "test/setup/global-e2e-full-setup.ts",
        "vite/node-globals-shim.js",
        "app/v3/otlpTransformWorker.ts",
      ],
      ignoreDependencies: [
        "@sentry/cli",
        "assert",
        "util",
        // The image's deploy step needs it; the webapp imports it once the archive store lands.
        "@internal/run-archive-database",
      ],
    },
    "internal-packages/dashboard-agent": {
      entry: ["trigger.config.ts", "src/investigation-sweep.ts", "src/maintenance.ts"],
      ignoreBinaries: ["rg"],
    },
    "internal-packages/observability-map": {
      entry: ["src/index.ts", "fixtures/**/*.{js,mjs,cjs,ts,mts,cts,tsx}"],
    },
    "internal-packages/otlp-importer": {
      ignoreDependencies: ["ts-proto"],
    },
    "internal-packages/run-engine": {
      // dequeueOnceProcess runs as a child process from a test, not as an import.
      entry: ["harness/**/*.ts", "src/engine/tests/helpers/dequeueOnceProcess.ts"],
    },
    "internal-packages/run-ops-database": {
      ignoreDependencies: ["@prisma/client", "prisma"],
    },
    "internal-packages/run-archive-database": {
      ignoreDependencies: ["@prisma/client", "prisma"],
    },
    "internal-packages/sdk-compat-tests": {
      entry: ["src/fixtures/**/*.{js,mjs,cjs,ts,mts,cts,tsx}"],
    },
    "internal-packages/testcontainers": {
      entry: ["scripts/**/*.{js,mjs,cjs,ts,mts,cts}"],
    },
    "internal-packages/tsql": {
      ignoreBinaries: ["tail"],
    },
    "internal-packages/webhook-sources": {
      entry: ["catalog/**/*.{js,mjs,cjs,ts,mts,cts}"],
    },
    "packages/build": {
      ignoreFiles: ["src/**/*-cjs.cts"],
      // loadTypescript.test.ts resolves the compiler aliases dynamically.
      ignoreDependencies: ["@typescript/typescript6", "typescript5", "typescript7"],
    },
    "packages/cli-v3": {
      entry: [
        "src/index.ts",
        "src/entryPoints/**/*.ts",
        "src/**/*-cjs.cts",
        "src/dev/devWatchdog.ts",
        "src/shims/esm.ts",
      ],
      ignoreDependencies: ["@epic-web/test-server", "execa", "find-up"],
      ignoreBinaries: ["xdg-open", "mkfifo"],
    },
    "packages/convex": {
      ignore: ["example/**"],
    },
    "packages/core": {
      ignoreFiles: ["src/**/*-cjs.cts"],
      ignoreDependencies: ["ai-v7"],
    },
    "packages/react-hooks": {
      ignoreDependencies: ["@types/react-dom"],
    },
    "packages/rsc": {
      ignoreFiles: ["src/**/*-cjs.cts"],
      ignoreDependencies: ["react", "react-dom"],
    },
    "packages/schema-to-json": {
      ignoreDependencies: ["runtypes", "superstruct", "valibot"],
    },
    "packages/trigger-sdk": {
      ignoreFiles: ["src/**/*-cjs.cts", "src/v3/index-browser.mts"],
      ignoreDependencies: ["@ai-sdk/react-v4", "ai-v7", "stripe"],
    },
    docs: {
      entry: ["snippets/**/*.jsx"],
      // Pages are content the docs app loads, not modules; their code samples aren't this repo's imports.
      ignoreFiles: ["style.css", "**/*.mdx"],
    },
  },
} satisfies KnipConfig;
