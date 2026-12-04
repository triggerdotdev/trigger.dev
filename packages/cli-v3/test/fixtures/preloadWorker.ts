import type { TaskRunExecution, WorkerManifest } from "@trigger.dev/core/v3";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";

export const PRELOAD_TASK_ID = "preload-task";

const require = createRequire(import.meta.url);
const workerSource = fileURLToPath(
  new URL("../../src/entryPoints/managed-run-worker.ts", import.meta.url)
);
const tsxApi = require.resolve("tsx/esm/api");
const coreV3 = require.resolve("@trigger.dev/core/v3");

/**
 * A deployed worker dir for the real managed run worker, with an init file and one task. Both print
 * when they're evaluated and which credentials they can see. The env the init file is imported with
 * can make it throw (FIXTURE_INIT_THROWS=1), exit the process (FIXTURE_INIT_EXITS=1) or never finish
 * (FIXTURE_INIT_HANGS=1).
 */
export async function createPreloadWorkerDir() {
  const dir = await mkdtemp(join(tmpdir(), "preload-worker-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));

  const workerManifest: WorkerManifest = {
    configPath: join(dir, "trigger.config.mjs"),
    workerEntryPoint: join(dir, "worker.mjs"),
    initEntryPoint: join(dir, "init.mjs"),
    runtime: "node",
    tasks: [
      {
        id: PRELOAD_TASK_ID,
        filePath: "src/trigger/preload.ts",
        entryPoint: join(dir, "task.mjs"),
        exportName: "preloadTask",
      },
    ],
  };

  const seen =
    "`customer=${process.env.CUSTOMER_SETTING} secretKey=${'TRIGGER_SECRET_KEY' in process.env} runToken=${'TRIGGER_RUN_TOKEN' in process.env} jwt=${'TRIGGER_JWT' in process.env}`";

  await writeFile(workerManifest.configPath, "export default {};\n");
  await writeFile(
    workerManifest.initEntryPoint!,
    [
      `console.log("[fixture] init evaluated " + ${seen});`,
      `if (process.env.FIXTURE_INIT_THROWS === "1") throw new Error("init failed on purpose");`,
      `if (process.env.FIXTURE_INIT_EXITS === "1") process.exit(1);`,
      `if (process.env.FIXTURE_INIT_HANGS === "1") await new Promise(() => {});`,
      "",
    ].join("\n")
  );
  await writeFile(
    join(dir, "task.mjs"),
    [
      `import core from ${JSON.stringify(pathToFileURL(coreV3).href)};`,
      `console.log("[fixture] task file evaluated " + ${seen});`,
      `core.resourceCatalog.registerTaskMetadata({ id: ${JSON.stringify(PRELOAD_TASK_ID)}, fns: { run: async () => { console.log("[fixture] task run"); return "done"; } } });`,
      "",
    ].join("\n")
  );
  // The worker is TypeScript, so the forked entry point registers tsx and then imports it.
  await writeFile(
    workerManifest.workerEntryPoint,
    [
      `import tsx from ${JSON.stringify(pathToFileURL(tsxApi).href)};`,
      "tsx.register();",
      `await import(${JSON.stringify(pathToFileURL(workerSource).href)});`,
      "",
    ].join("\n")
  );
  await writeFile(join(dir, "index.json"), JSON.stringify(workerManifest));

  return { dir, workerManifest };
}

export function preloadTaskExecution(runId = "run_preloadtest"): TaskRunExecution {
  const now = new Date();

  return {
    attempt: { number: 1, startedAt: now },
    run: {
      id: runId,
      payload: JSON.stringify({}),
      payloadType: "application/json",
      tags: [],
      isTest: false,
      isReplay: false,
      createdAt: now,
      startedAt: now,
    },
    task: { id: PRELOAD_TASK_ID, filePath: "src/trigger/preload.ts" },
    queue: { id: "queue_1", name: `task/${PRELOAD_TASK_ID}` },
    environment: { id: "env_1", slug: "prod", type: "PRODUCTION" },
    organization: { id: "org_1", slug: "org", name: "Org" },
    project: { id: "proj_1", ref: "proj_ref", slug: "proj", name: "Project" },
    machine: { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0 },
  };
}
