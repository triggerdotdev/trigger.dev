import type { BuildManifest, WorkerManifest } from "@trigger.dev/core/v3/schemas";

type DeepPartial<T> = T extends object
  ? {
      [P in keyof T]?: DeepPartial<T[P]>;
    }
  : T;

export interface TestCaseRun {
  task: {
    id: string;
    filePath: string;
    exportName?: string;
  };
  payload: string;
  payloadType?: string;
  result: {
    ok: boolean;
    durationMs?: number;
    output?: string;
    outputType?: string;
    spans?: string[];
  };
}

export interface TestCase {
  resolveEnv?: { [key: string]: string };
  id: string;
  workspaceRelativeDir?: string;
  wantConfigNotFoundError?: boolean;
  wantConfigInvalidError?: boolean;
  wantBuildWorkerError?: boolean;
  wantIndexingError?: boolean;
  wantWorkerError?: boolean;
  wantDependenciesError?: boolean;
  wantInstallationError?: boolean;
  buildManifestMatcher?: DeepPartial<BuildManifest>;
  workerManifestMatcher?: DeepPartial<WorkerManifest>;
  runs?: TestCaseRun[];
  tsconfig?: string;
  envVars?: { [key: string]: string };
  /** Also bundle through deploy's shared bundle step and compare with a direct deploy build */
  checkDeployBundleParity?: boolean;
  /** Also run the CLI's credential-free `build` command against the fixture */
  checkBuildCommand?: boolean;
  /** Also build the fixture's image with `build --image`, when Docker can (see e2e/buildCommand.ts) */
  checkBuildImage?: BuildImageCheck;
  /** Also check how `build` reports the fixture's indexing failures (see e2e/buildCommand.ts) */
  checkBuildIndexing?: BuildIndexingCheck;
}

export type BuildIndexingCheck = "import-error" | "env-at-load" | "extensions";

export type BuildImageCheck = {
  /** A variable the image build needs, given a sentinel value through --env-file */
  envVar: string;
  /** A task the image's index lists */
  taskId: string;
  /** The fixture's config to build, when not its default one */
  config?: string;
  /** Warnings trigger-build.json has, among others */
  warnings?: string[];
};

export const fixturesConfig: TestCase[] = [
  {
    id: "hello-world",
    buildManifestMatcher: {
      runtime: "node",
      externals: [
        {
          name: "import-in-the-middle",
          version: "3.0.1",
        },
      ],
      files: [{ entry: "src/trigger/helloWorld.ts" }],
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "helloWorld",
          filePath: "src/trigger/helloWorld.ts",
        },
      ],
    },
    runs: [
      {
        task: { id: "helloWorld", filePath: "src/trigger/helloWorld.ts", exportName: "helloWorld" },
        payload: "{}",
        result: { ok: true, durationMs: 500 },
      },
    ],
    tsconfig: "tsconfig.json",
    checkDeployBundleParity: true,
    checkBuildCommand: true,
  },
  {
    id: "otel-telemetry-loader",
    buildManifestMatcher: {
      runtime: "node",
      externals: [
        {
          name: "openai",
          version: "4.47.0",
        },
        {
          name: "import-in-the-middle",
          version: "3.0.1",
        },
      ],
      files: [{ entry: "src/trigger/ai.ts" }],
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "ai",
          filePath: "src/trigger/ai.ts",
        },
      ],
    },
    runs: [
      {
        task: { id: "ai", filePath: "src/trigger/ai.ts" },
        payload: '{"prompt":"be funny"}',
        result: { ok: true, durationMs: 1 },
      },
    ],
    tsconfig: "tsconfig.json",
    envVars: {
      OPENAI_API_KEY: "my-api-key",
    },
  },
  {
    id: "emit-decorator-metadata",
    buildManifestMatcher: {
      runtime: "node",
      externals: [
        {
          name: "import-in-the-middle",
          version: "3.0.1",
        },
      ],
      files: [{ entry: "src/trigger/decorators.ts" }],
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "decoratorsTask",
          filePath: "src/trigger/decorators.ts",
        },
      ],
    },
    runs: [
      {
        task: { id: "decoratorsTask", filePath: "src/trigger/decorators.ts" },
        payload: "{}",
        result: { ok: true, durationMs: 1 },
      },
    ],
    tsconfig: "tsconfig.json",
  },
  {
    id: "monorepo-react-email",
    workspaceRelativeDir: "packages/trigger",
    tsconfig: "tsconfig.json",
    buildManifestMatcher: {
      runtime: "node",
      externals: [
        {
          name: "import-in-the-middle",
          version: "3.0.1",
        },
      ],
      files: [{ entry: "src/reactEmail.tsx" }],
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "react-email",
          filePath: "src/reactEmail.tsx",
        },
      ],
    },
    runs: [
      {
        task: { id: "react-email", filePath: "src/reactEmail.tsx" },
        payload: "{}",
        result: {
          ok: true,
          output:
            '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><!--$--><html dir="ltr" lang="en"><a href="https://example.com" style="line-height:100%;text-decoration:none;display:inline-block;max-width:100%;mso-padding-alt:0px;background:#000;color:#fff;padding:12px 20px 12px 20px" target="_blank"><span><!--[if mso]><i style="mso-font-width:500%;mso-text-raise:18" hidden>&#8202;&#8202;</i><![endif]--></span><span style="max-width:100%;display:inline-block;line-height:120%;mso-padding-alt:0px;mso-text-raise:9px">Click me</span><span><!--[if mso]><i style="mso-font-width:500%" hidden>&#8202;&#8202;&#8203;</i><![endif]--></span></a></html><!--/$-->',
          outputType: "text/plain",
        },
      },
    ],
  },
  {
    id: "esm-only-external",
    buildManifestMatcher: {
      runtime: "node",
      externals: [
        {
          name: "import-in-the-middle",
          version: "3.0.1",
        },
        {
          name: "mupdf",
          version: "0.3.0",
        },
      ],
      files: [{ entry: "src/trigger/helloWorld.ts" }],
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "helloWorld",
          filePath: "src/trigger/helloWorld.ts",
        },
      ],
    },
    runs: [
      {
        task: { id: "helloWorld", filePath: "src/trigger/helloWorld.ts" },
        payload: "{}",
        result: { ok: true, durationMs: 1 },
      },
    ],
    tsconfig: "tsconfig.json",
  },
  {
    id: "index-throws",
    wantIndexingError: true,
    checkBuildIndexing: "import-error",
  },
  {
    id: "index-env-at-load",
    envVars: {
      REQUIRED_AT_LOAD: "from-test-env",
    },
    workerManifestMatcher: {
      tasks: [
        {
          id: "needsEnvAtLoad",
          filePath: "src/trigger/needsEnvAtLoad.ts",
        },
      ],
    },
    checkBuildIndexing: "env-at-load",
    // The task file needs it at import, so only the image's index step gets it
    checkBuildImage: { envVar: "REQUIRED_AT_LOAD", taskId: "needsEnvAtLoad" },
  },
  {
    id: "build-extensions",
    checkBuildIndexing: "extensions",
    // prisma generate fails without it, and the task file needs the client generate wrote
    checkBuildImage: {
      envVar: "DATABASE_URL",
      taskId: "usesGeneratedClient",
      config: "trigger.prisma-image.config.ts",
      warnings: [
        "prisma migrate deploy was left out of the image: trigger build never migrates a database.",
        "Build env vars from extensions were passed to prisma generate only: DATABASE_URL.",
      ],
    },
  },
];
