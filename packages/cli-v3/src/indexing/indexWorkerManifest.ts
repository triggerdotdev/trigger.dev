import {
  execOptionsForRuntime,
  execPathForRuntime,
  isBunRuntime,
} from "@trigger.dev/core/v3/build";
import {
  DuplicateTaskIdsError,
  WebhookIndexingError,
  TaskIndexingImportError,
  TaskMetadataParseError,
  UncaughtExceptionError,
} from "@trigger.dev/core/v3/errors";
import {
  type BuildManifest,
  type BuildRuntime,
  INDEXER_COLLECTS_MACHINES_ENV,
  indexerToWorkerMessages,
  type WorkerManifest,
} from "@trigger.dev/core/v3/schemas";
import { parseMessageFromCatalog } from "@trigger.dev/core/v3/zodMessageHandler";
import { fork } from "node:child_process";

export const INDEX_WORKER_TIMEOUT_MESSAGE = "Worker timed out";

export type IndexWorkerManifestOptions = {
  runtime: BuildRuntime;
  /** The binary that runs the worker. Defaults to the runtime's, `execPathForRuntime` */
  execPath?: string;
  indexWorkerPath: string;
  buildManifestPath: string;
  nodeOptions?: string;
  env: Record<string, string | undefined>;
  cwd?: string;
  otelHookInclude?: string[];
  otelHookExclude?: string[];
  handleStdout?: (data: string) => void;
  handleStderr?: (data: string) => void;
  /**
   * Settle only once the killed worker has exited, for a caller that removes its `cwd` next:
   * Windows refuses that while a process still runs in it. Off by default.
   */
  waitForExit?: boolean;
  /** How long the worker gets to report before it is killed. For tests: callers keep the default. */
  timeoutMs?: number;
};

/**
 * Indexes a deploy bundle as an image's index step does, with what its build manifest sets: the
 * runtime, its node options and the OTel import hooks. Deploy's index step and `trigger build
 * --image`'s share it, so the two can't drift apart.
 */
export async function indexDeployBundle(
  buildManifest: BuildManifest,
  options: Pick<
    IndexWorkerManifestOptions,
    "buildManifestPath" | "env" | "handleStdout" | "handleStderr"
  >
) {
  return await indexWorkerManifest({
    runtime: buildManifest.runtime,
    indexWorkerPath: buildManifest.indexWorkerEntryPoint,
    nodeOptions: execOptionsForRuntime(buildManifest.runtime, buildManifest),
    otelHookExclude: buildManifest.otelImportHook?.exclude,
    otelHookInclude: buildManifest.otelImportHook?.include,
    ...options,
  });
}

export async function indexWorkerManifest({
  runtime,
  execPath = execPathForRuntime(runtime),
  indexWorkerPath,
  buildManifestPath,
  nodeOptions,
  env: $env,
  cwd,
  otelHookInclude,
  otelHookExclude,
  handleStderr,
  handleStdout,
  waitForExit = false,
  timeoutMs = 20_000,
}: IndexWorkerManifestOptions) {
  return await new Promise<WorkerManifest>((settleResolve, settleReject) => {
    let resolved = false;
    // With waitForExit, the first outcome waits here for the worker's "exit" (or a failed kill).
    // A later report never replaces it, as a settled promise ignores one by default.
    let heldOutcome: (() => void) | undefined;
    const settleNowOrOnExit = (settle: () => void) => {
      if (waitForExit) {
        heldOutcome ??= settle;
      } else {
        settle();
      }
    };
    const resolve = (manifest: WorkerManifest) => settleNowOrOnExit(() => settleResolve(manifest));
    const reject = (error: unknown) => settleNowOrOnExit(() => settleReject(error));

    const child = fork(indexWorkerPath, {
      stdio: [/*stdin*/ "ignore", /*stdout*/ "pipe", /*stderr*/ "pipe", "ipc"],
      cwd,
      env: {
        ...$env,
        OTEL_IMPORT_HOOK_INCLUDES: otelHookInclude?.join(","),
        OTEL_IMPORT_HOOK_EXCLUDES: otelHookExclude?.join(","),
        TRIGGER_BUILD_MANIFEST_PATH: buildManifestPath,
        NODE_OPTIONS: nodeOptions,
        TRIGGER_INDEXING: "1",
        [INDEXER_COLLECTS_MACHINES_ENV]: "1",
      },
      execPath,
    });

    // Set a timeout to kill the child process if it doesn't respond
    const timeout = setTimeout(() => {
      if (resolved) {
        return;
      }

      resolved = true;
      // Reject first: a failed kill emits "error" synchronously, which only releases a held outcome
      reject(new Error(INDEX_WORKER_TIMEOUT_MESSAGE));
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("message", async (msg: any) => {
      const message = parseMessageFromCatalog(msg, indexerToWorkerMessages);

      switch (message.type) {
        case "INDEX_COMPLETE": {
          clearTimeout(timeout);
          resolved = true;
          if (message.payload.importErrors.length > 0) {
            reject(
              new TaskIndexingImportError(message.payload.importErrors, message.payload.manifest)
            );
          } else {
            resolve(message.payload.manifest);
          }
          child.kill("SIGKILL");
          break;
        }
        case "TASKS_FAILED_TO_PARSE": {
          clearTimeout(timeout);
          resolved = true;
          reject(new TaskMetadataParseError(message.payload.zodIssues, message.payload.tasks));
          child.kill("SIGKILL");
          break;
        }
        case "TASKS_FAILED_TO_INDEX": {
          clearTimeout(timeout);
          resolved = true;
          reject(new DuplicateTaskIdsError(message.payload.collisions));
          child.kill("SIGKILL");
          break;
        }
        case "WEBHOOKS_FAILED_TO_INDEX": {
          clearTimeout(timeout);
          resolved = true;
          reject(
            new WebhookIndexingError(message.payload.collisions, message.payload.problems ?? [])
          );
          child.kill("SIGKILL");
          break;
        }
        case "UNCAUGHT_EXCEPTION": {
          clearTimeout(timeout);
          resolved = true;
          reject(new UncaughtExceptionError(message.payload.error, message.payload.origin));
          child.kill("SIGKILL");
          break;
        }
      }
    });

    // A missing binary emits "error" and never "exit", so without this the CLI crashes. A failed
    // kill emits it too, with no "exit" to release a held outcome either.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (resolved) {
        heldOutcome?.();
        return;
      }

      clearTimeout(timeout);
      resolved = true;
      settleReject(
        error.code === "ENOENT" && isBunRuntime(runtime)
          ? new Error(
              `bun runtimes need Bun installed locally: install it or set BUN_INSTALL (${error.message})`
            )
          : error
      );
    });

    child.on("exit", (code) => {
      if (!resolved) {
        clearTimeout(timeout);
        resolved = true;
        reject(new Error(`Worker exited with code ${code}`));
      }
      heldOutcome?.();
    });

    child.stdout?.on("data", (data) => {
      handleStdout?.(data.toString());
    });

    child.stderr?.on("data", (data) => {
      handleStderr?.(data.toString());
    });
  });
}
