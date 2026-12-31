import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SemanticInternalAttributes, type WorkerManifest } from "@trigger.dev/core/v3";
import {
  createPreloadWorkerDir,
  PRELOAD_TASK_ID,
  preloadTaskExecution,
} from "../../../test/fixtures/preloadWorker.js";
import { RunnerEnv } from "./env.js";
import type { SendDebugLogOptions } from "./logger.js";
import type { TaskRunProcess } from "../../executions/taskRunProcess.js";
import { SecretEnv } from "./secretEnv.js";
import {
  forkEnvFromRunEnv,
  preloadEnvFromAttemptEnv,
  TaskRunProcessProvider,
} from "./taskRunProcessProvider.js";

describe("forkEnvFromRunEnv", () => {
  // Catches: the run's secret key, run token or user env vars reaching the task process's fork env.
  it("keeps only the non-secret keys the task process needs before its first IPC message", () => {
    const runEnv = {
      TRIGGER_SECRET_KEY: "secret",
      TRIGGER_RUN_TOKEN: "token",
      TRIGGER_API_URL: "https://api.example.com",
      USER_DEFINED: "value",
      TRIGGER_PROJECT_REF: "proj_abc",
      TRIGGER_LOG_LEVEL: "debug",
      TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: "2048",
      NODE_EXTRA_CA_CERTS: "/certs/ca.pem",
      UV_THREADPOOL_SIZE: "16",
      LD_LIBRARY_PATH: "/app/lib",
    };

    expect(forkEnvFromRunEnv(runEnv)).toEqual({
      TRIGGER_PROJECT_REF: "proj_abc",
      TRIGGER_LOG_LEVEL: "debug",
      TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: "2048",
      NODE_EXTRA_CA_CERTS: "/certs/ca.pem",
      UV_THREADPOOL_SIZE: "16",
      LD_LIBRARY_PATH: "/app/lib",
    });
  });

  // Catches: a truthiness check dropping a key the run deliberately set to an empty string.
  it("keeps empty values", () => {
    expect(forkEnvFromRunEnv({ TRIGGER_LOG_LEVEL: "" })).toEqual({ TRIGGER_LOG_LEVEL: "" });
  });

  // Catches: Node, OpenSSL, libuv or loader settings from the run not applying because they arrive after startup.
  it("keeps the startup-only settings and every libuv variable", () => {
    const startupEnv = {
      TZ: "Europe/London",
      LD_PRELOAD: "/app/lib/libjemalloc.so",
      OPENSSL_CONF: "/app/openssl.cnf",
      OPENSSL_MODULES: "/app/ossl-modules",
      SSL_CERT_DIR: "/etc/ssl/certs",
      NODE_ICU_DATA: "/app/icu",
      UV_THREADPOOL_SIZE: "16",
      UV_USE_IO_URING: "0",
    };

    expect(forkEnvFromRunEnv({ ...startupEnv, TRIGGER_SECRET_KEY: "secret" })).toEqual(startupEnv);
  });

  // Catches: Node's startup proxy (NODE_USE_ENV_PROXY) not applying because the proxy settings arrive over IPC.
  it("keeps the proxy settings only when the run turns on Node's env proxy", () => {
    const proxyEnv = {
      HTTP_PROXY: "http://user:pass@proxy.example.com:8080",
      HTTPS_PROXY: "http://user:pass@proxy.example.com:8080",
      NO_PROXY: "localhost",
    };

    expect(forkEnvFromRunEnv(proxyEnv)).toEqual({});
    expect(forkEnvFromRunEnv({ ...proxyEnv, NODE_USE_ENV_PROXY: "0" })).toEqual({});
    expect(
      forkEnvFromRunEnv({ ...proxyEnv, NODE_USE_ENV_PROXY: "1", USER_DEFINED: "value" })
    ).toEqual({ ...proxyEnv, NODE_USE_ENV_PROXY: "1" });
  });
});

// What the webapp sends with an attempt: environment vars, run credentials and run identity.
const attemptEnv = {
  CUSTOMER_SETTING: "customer-value",
  TRIGGER_API_URL: "http://127.0.0.1:9",
  TRIGGER_SECRET_KEY: "tr_prod_secret",
  TRIGGER_RUN_TOKEN: "run-token",
  TRIGGER_TELEMETRY_TOKEN: "telemetry-token",
  TRIGGER_JWT: "usage-jwt",
  TRIGGER_RUN_ID: "run_previous",
  USAGE_EVENT_URL: "http://127.0.0.1:9/usage",
  USAGE_HEARTBEAT_INTERVAL_MS: "30000",
};

describe("preloadEnvFromAttemptEnv", () => {
  // Catches: a run credential or the previous run's identity reaching customer code before a run exists.
  it("keeps the environment's vars and drops run credentials and identity", () => {
    const { TRIGGER_OTEL_RESOURCE_ATTRIBUTES, ...env } =
      preloadEnvFromAttemptEnv(attemptEnv, preloadTaskExecution()) ?? {};

    expect(env).toEqual({
      CUSTOMER_SETTING: "customer-value",
      TRIGGER_API_URL: "http://127.0.0.1:9",
    });
    expect(TRIGGER_OTEL_RESOURCE_ATTRIBUTES).toBeDefined();
  });

  // Catches: the last attempt's telemetry token reaching a preload through the OTLP headers
  // variable, where customer code could read it and the SDK would send it before any run exists.
  it("drops the telemetry token from the OTLP headers variable and keeps the other headers", () => {
    const env = preloadEnvFromAttemptEnv(
      {
        ...attemptEnv,
        OTEL_EXPORTER_OTLP_HEADERS: "x-custom=kept,x-trigger-ingest-token=Bearer%20telemetry-token",
      },
      preloadTaskExecution()
    );

    expect(env?.OTEL_EXPORTER_OTLP_HEADERS).toBe("x-custom=kept");
    expect(env?.TRIGGER_TELEMETRY_TOKEN).toBeUndefined();
  });

  // Catches: the preload's telemetry losing the attempt's resource attributes, or missing the
  // environment, project and machine the process will run in.
  it("adds the last run's environment, project and machine to the attempt's resource attributes", () => {
    const env = preloadEnvFromAttemptEnv(
      {
        ...attemptEnv,
        TRIGGER_OTEL_RESOURCE_ATTRIBUTES: JSON.stringify({
          [SemanticInternalAttributes.TASK_EVENT_STORE]: "taskEventPartitioned",
        }),
      },
      preloadTaskExecution()
    );

    expect(JSON.parse(env?.TRIGGER_OTEL_RESOURCE_ATTRIBUTES ?? "{}")).toEqual({
      [SemanticInternalAttributes.TASK_EVENT_STORE]: "taskEventPartitioned",
      [SemanticInternalAttributes.ENVIRONMENT_ID]: "env_1",
      [SemanticInternalAttributes.ENVIRONMENT_TYPE]: "PRODUCTION",
      [SemanticInternalAttributes.ORGANIZATION_ID]: "org_1",
      [SemanticInternalAttributes.ORGANIZATION_SLUG]: "org",
      [SemanticInternalAttributes.ORGANIZATION_NAME]: "Org",
      [SemanticInternalAttributes.PROJECT_ID]: "proj_1",
      [SemanticInternalAttributes.PROJECT_REF]: "proj_ref",
      [SemanticInternalAttributes.PROJECT_NAME]: "Project",
      [SemanticInternalAttributes.MACHINE_PRESET_NAME]: "small-1x",
      [SemanticInternalAttributes.MACHINE_PRESET_CPU]: 0.5,
      [SemanticInternalAttributes.MACHINE_PRESET_MEMORY]: 0.5,
      [SemanticInternalAttributes.MACHINE_PRESET_CENTS_PER_MS]: 0,
    });
  });

  // Catches: the escape hatch not turning preloading off.
  it("turns preloading off when the environment sets TRIGGER_PRELOAD_DISABLED", () => {
    const execution = preloadTaskExecution();
    expect(
      preloadEnvFromAttemptEnv({ ...attemptEnv, TRIGGER_PRELOAD_DISABLED: "1" }, execution)
    ).toBe(undefined);
    expect(
      preloadEnvFromAttemptEnv({ ...attemptEnv, TRIGGER_PRELOAD_DISABLED: "true" }, execution)
    ).toBe(undefined);
  });
});

function createProvider(
  workerManifest: WorkerManifest,
  processKeepAliveEnabled: boolean,
  processKeepAliveMaxExecutionCount = 10
) {
  const debugLogs: SendDebugLogOptions[] = [];
  const env = new RunnerEnv({
    TRIGGER_CONTENT_HASH: "hash",
    TRIGGER_PROJECT_ID: "proj_1",
    TRIGGER_PROJECT_REF: "proj_ref",
    TRIGGER_DEPLOYMENT_ID: "deploy_1",
    TRIGGER_DEPLOYMENT_VERSION: "20261203.1",
    TRIGGER_ENV_ID: "env_1",
    TRIGGER_RUNNER_ID: "runner_1",
    TRIGGER_POD_SCHEDULED_AT_MS: "1",
    TRIGGER_DEQUEUED_AT_MS: "1",
    TRIGGER_SUPERVISOR_API_PROTOCOL: "http",
    TRIGGER_SUPERVISOR_API_DOMAIN: "127.0.0.1",
    TRIGGER_SUPERVISOR_API_PORT: "9",
    TRIGGER_WORKER_INSTANCE_NAME: "worker",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
  });

  const provider = new TaskRunProcessProvider({
    workerManifest,
    env,
    logger: { sendDebugLog: (log) => debugLogs.push(log) },
    processKeepAliveEnabled,
    processKeepAliveMaxExecutionCount,
  });
  onTestFinished(() => provider.cleanup());

  return { provider, debugLogs };
}

// The provider forks the worker in the current directory, where it reads index.json.
async function inWorkerDir() {
  const worker = await createPreloadWorkerDir();
  const cwd = process.cwd();
  process.chdir(worker.dir);
  onTestFinished(() => process.chdir(cwd));
  return worker;
}

function captureStdout() {
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => consoleLog.mockRestore());
  return () => consoleLog.mock.calls.map((args) => args.join(" ")).join("\n");
}

function preload(env: Record<string, string>) {
  const preloadEnv = preloadEnvFromAttemptEnv(env, preloadTaskExecution());
  if (!preloadEnv) throw new Error("preload turned off");
  return { taskId: PRELOAD_TASK_ID, env: SecretEnv.takeFrom(preloadEnv) };
}

function count(haystack: string, needle: string) {
  return haystack.split(needle).length - 1;
}

type OtlpResource = { attributes?: Array<{ key: string; value: Record<string, unknown> }> };

// Receives the worker's OTLP/HTTP JSON exports and keeps each span and log batch's resource.
async function startOtlpCollector() {
  const resources = {
    traces: [] as Record<string, unknown>[],
    logs: [] as Record<string, unknown>[],
  };

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const signal =
        req.url === "/v1/traces" ? "traces" : req.url === "/v1/logs" ? "logs" : undefined;
      if (signal) {
        const parsed = JSON.parse(body) as Record<string, Array<{ resource?: OtlpResource }>>;
        for (const { resource } of parsed.resourceSpans ?? parsed.resourceLogs ?? []) {
          resources[signal].push(
            Object.fromEntries(
              (resource?.attributes ?? []).map(({ key, value }) => [key, Object.values(value)[0]])
            )
          );
        }
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, resources };
}

describe("TaskRunProcessProvider preload", () => {
  // Catches: the process that replaces a suspended one importing the task only when the next run
  // arrives, or the preload importing with run credentials.
  it("imports the init and task files while waiting, so the next run skips the import", async () => {
    const { workerManifest } = await inWorkerDir();
    const stdout = captureStdout();
    const { provider, debugLogs } = createProvider(workerManifest, true);

    const taskRunProcess = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: preload(attemptEnv),
    });

    // The preload is still importing here, as when a run arrives right after a suspend.
    expect(await provider.awaitPreload(taskRunProcess)).toBe(true);
    expect(debugLogs.map((log) => log.message)).toContain(
      "[taskRunProcessProvider] Waited for preload"
    );
    expect(stdout()).toContain(
      "[fixture] task file evaluated customer=customer-value secretKey=false runToken=false jwt=false"
    );
    expect(stdout()).toContain("[fixture] init evaluated customer=customer-value secretKey=false");

    const result = await taskRunProcess.execute({
      payload: { execution: preloadTaskExecution(), traceContext: {}, metrics: [] },
      messageId: "msg_1",
      env: attemptEnv,
    });

    expect(result.ok).toBe(true);
    expect(count(stdout(), "[fixture] task file evaluated")).toBe(1);
    expect(count(stdout(), "[fixture] init evaluated")).toBe(1);
    expect(stdout()).not.toContain(`Imported task ${PRELOAD_TASK_ID}`);
  }, 60_000);

  // Catches: a throwing init file wedging the container, or poisoning the process the run then uses
  // (a module that threw stays failed for the life of the process).
  it("replaces a process whose preload failed, and the run imports in a fresh one", async () => {
    const { workerManifest } = await inWorkerDir();
    const stdout = captureStdout();
    const { provider, debugLogs } = createProvider(workerManifest, true);

    const preloaded = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: preload({ ...attemptEnv, FIXTURE_INIT_THROWS: "1" }),
    });

    expect(await provider.awaitPreload(preloaded)).toBe(false);
    expect(preloaded.isBeingKilled).toBe(true);
    expect(debugLogs.map((log) => log.message)).toContain(
      "[taskRunProcessProvider] Preload failed, replacing process"
    );

    const fresh = await provider.getProcess({ taskRunEnv: {}, isWarmStart: true });
    expect(fresh.pid).not.toBe(preloaded.pid);

    const result = await fresh.execute({
      payload: { execution: preloadTaskExecution(), traceContext: {}, metrics: [] },
      messageId: "msg_1",
      env: attemptEnv,
    });

    expect(result.ok).toBe(true);
    expect(stdout()).toContain(`Imported task ${PRELOAD_TASK_ID}`);
  }, 60_000);

  // Catches: the preload building the process's telemetry before any run exists, so the next run's
  // spans and logs carry no environment and are stored under none (its trace shows only the root).
  it("exports the next run's spans and logs with its environment, project and machine", async () => {
    const collector = await startOtlpCollector();
    const { workerManifest } = await inWorkerDir();
    const stdout = captureStdout();
    const { provider } = createProvider(workerManifest, true);
    const env = { ...attemptEnv, TRIGGER_OTEL_EXPORTER_OTLP_ENDPOINT: collector.url };

    const taskRunProcess = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: preload(env),
    });
    expect(await provider.awaitPreload(taskRunProcess)).toBe(true);

    const result = await taskRunProcess.execute({
      payload: { execution: preloadTaskExecution(), traceContext: {}, metrics: [] },
      messageId: "msg_1",
      env,
    });

    expect(result.ok).toBe(true);
    expect(stdout()).toContain("[fixture] task run");
    await vi.waitFor(
      () => {
        expect(collector.resources.traces.length).toBeGreaterThan(0);
        expect(collector.resources.logs.length).toBeGreaterThan(0);
      },
      { timeout: 10_000 }
    );

    for (const resource of [...collector.resources.traces, ...collector.resources.logs]) {
      expect(resource).toMatchObject({
        [SemanticInternalAttributes.ENVIRONMENT_ID]: "env_1",
        [SemanticInternalAttributes.ORGANIZATION_ID]: "org_1",
        [SemanticInternalAttributes.PROJECT_ID]: "proj_1",
        [SemanticInternalAttributes.MACHINE_PRESET_NAME]: "small-1x",
      });
    }
  }, 60_000);

  // Catches: preloading, and holding the previous run's env, without processKeepAlive.
  it("never preloads with keep-alive off, and zeroes the env it was given", async () => {
    const { workerManifest } = await inWorkerDir();
    const stdout = captureStdout();
    const { provider } = createProvider(workerManifest, false);

    const toPreload = preload(attemptEnv);
    const taskRunProcess = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: toPreload,
    });
    onTestFinished(() => taskRunProcess.kill("SIGKILL"));

    expect(provider.preloadEnabled).toBe(false);
    expect(toPreload.env.toRecord()).toEqual({});
    expect(await provider.awaitPreload(taskRunProcess)).toBe(true);
    expect(stdout()).not.toContain("[fixture] task file evaluated");
  }, 60_000);

  // Catches: the kept env outliving a getProcess call that throws before the preload is sent.
  it("zeroes the preload env when creating the process throws", async () => {
    const { workerManifest } = await inWorkerDir();
    const { provider } = createProvider(workerManifest, true);
    vi.spyOn(provider as any, "createTaskRunProcess").mockImplementation(() => {
      throw new Error("fork failed");
    });

    const toPreload = preload(attemptEnv);
    await expect(
      provider.getProcess({ taskRunEnv: {}, isWarmStart: true, preload: toPreload })
    ).rejects.toThrow("fork failed");
    expect(toPreload.env.toRecord()).toEqual({});
  });

  // Catches: only the suspend path preloading. A process replaced because it hit the execution
  // limit, or because it died after a run, goes through the same getProcess call.
  it.each([
    {
      reason: "execution limit",
      retire: async (provider: TaskRunProcessProvider, taskRunProcess: TaskRunProcess) =>
        provider.returnProcess(taskRunProcess),
    },
    {
      // The child crashed on its own, as after a run that exited or ran out of memory.
      reason: "unhealthy",
      retire: async (_provider: TaskRunProcessProvider, taskRunProcess: TaskRunProcess) => {
        const exited = taskRunProcess.onExit.waitFor();
        process.kill(taskRunProcess.pid!, "SIGKILL");
        await exited;
      },
    },
  ])(
    "preloads the process that replaces one retired for $reason",
    async ({ retire }) => {
      const { workerManifest } = await inWorkerDir();
      const stdout = captureStdout();
      const { provider } = createProvider(workerManifest, true, 1);

      const first = await provider.getProcess({ taskRunEnv: {}, isWarmStart: true });
      await retire(provider, first);

      const replacement = await provider.getProcess({
        taskRunEnv: {},
        isWarmStart: true,
        preload: preload(attemptEnv),
      });

      expect(replacement.pid).not.toBe(first.pid);
      expect(await provider.awaitPreload(replacement)).toBe(true);
      expect(stdout()).toContain("[fixture] task file evaluated customer=customer-value");
    },
    60_000
  );

  // Catches: a run waiting out the whole preload timeout because the child exited mid-import and
  // never acked.
  it("fails the preload as soon as the child exits during it", async () => {
    const { workerManifest } = await inWorkerDir();
    captureStdout();
    const { provider, debugLogs } = createProvider(workerManifest, true);

    const preloaded = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: preload({ ...attemptEnv, FIXTURE_INIT_EXITS: "1" }),
    });

    const startedAt = performance.now();
    expect(await provider.awaitPreload(preloaded)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(15_000);
    expect(debugLogs).toContainEqual(
      expect.objectContaining({
        message: "[taskRunProcessProvider] Preload failed, replacing process",
        properties: expect.objectContaining({ error: "process exited" }),
      })
    );
  }, 60_000);

  // Catches: a hung init file holding the container's next run forever.
  it("times out a preload that never finishes", async () => {
    const { workerManifest } = await inWorkerDir();
    captureStdout();
    const { provider } = createProvider(workerManifest, true);

    const taskRunProcess = await provider.getProcess({ taskRunEnv: {}, isWarmStart: true });
    const env = preloadEnvFromAttemptEnv(
      { ...attemptEnv, FIXTURE_INIT_HANGS: "1" },
      preloadTaskExecution()
    )!;

    const result = await taskRunProcess.preload({ taskId: PRELOAD_TASK_ID, env }, 3_000);

    expect(result).toMatchObject({ ok: false, error: "timeout" });
  }, 60_000);

  // Catches: a requeue or suspend during a preload waiting out the whole timeout, because the
  // execution's shutdown detached every onExit handler before the child's exit was posted.
  it("fails a hung preload at once when its process is killed after a shutdown detached its handlers", async () => {
    const { workerManifest } = await inWorkerDir();
    captureStdout();
    const { provider } = createProvider(workerManifest, true);

    const taskRunProcess = await provider.getProcess({ taskRunEnv: {}, isWarmStart: true });
    const env = preloadEnvFromAttemptEnv(
      { ...attemptEnv, FIXTURE_INIT_HANGS: "1" },
      preloadTaskExecution()
    )!;

    const pending = taskRunProcess.preload({ taskId: PRELOAD_TASK_ID, env }, 30_000);
    await taskRunProcess.kill("SIGKILL");
    taskRunProcess.unsafeDetachEvtHandlers();

    const startedAt = performance.now();
    expect(await pending).toMatchObject({ ok: false, error: "process exited" });
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  }, 60_000);

  // Catches: the next run being sent to a preloaded process that has since died.
  it("reports a preloaded process that exited while idle as unusable", async () => {
    const { workerManifest } = await inWorkerDir();
    captureStdout();
    const { provider } = createProvider(workerManifest, true);

    const preloaded = await provider.getProcess({
      taskRunEnv: {},
      isWarmStart: true,
      preload: preload(attemptEnv),
    });
    expect(await provider.awaitPreload(preloaded)).toBe(true);

    const exited = preloaded.onExit.waitFor();
    process.kill(preloaded.pid!, "SIGKILL");
    await exited;

    expect(await provider.awaitPreload(preloaded)).toBe(false);
  }, 60_000);
});

describe("TaskRunProcessProvider cancel", () => {
  // Catches: the next run getting a process that is killed when the last run's cancel finishes, or
  // the last run's onCancel hook being cut short to make room for the next run, or both processes
  // running at once in a container sized for one.
  it.each([
    { when: "before", cancelFirst: true },
    { when: "after", cancelFirst: false },
  ])(
    "doesn't reuse a process that is cancelled just $when it is returned",
    async ({ cancelFirst }) => {
      const dir = await mkdtemp(join(tmpdir(), "task-run-process-provider-"));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const workerEntryPoint = join(dir, "child.mjs");
      const hookDone = join(dir, "hook-done");
      // Takes a second to answer a cancel, like a task with a slow onCancel hook.
      await writeFile(
        workerEntryPoint,
        `import { writeFileSync } from "node:fs";
        process.on("message", ({ id, message }) => {
          const ack = () => process.send({ type: "ACK", id, message: {} });
          if (message.type !== "CANCEL") return ack();
          setTimeout(() => {
            writeFileSync(${JSON.stringify(hookDone)}, "");
            ack();
          }, 1000);
        });\n`
      );
      const { provider } = createProvider(
        { configPath: "trigger.config.ts", tasks: [], workerEntryPoint, runtime: "node" },
        true
      );

      const first = await provider.getProcess({ taskRunEnv: {} });
      let cancelling = cancelFirst ? first.cancel() : undefined;
      await provider.returnProcess(first);
      cancelling ??= first.cancel();

      const second = await provider.getProcess({ taskRunEnv: {} });
      expect(second).not.toBe(first);
      expect(second.isHealthy).toBe(true);
      expect(existsSync(hookDone)).toBe(true);
      // Throws once the process is gone.
      expect(() => process.kill(first.pid!, 0)).toThrow();

      await cancelling;
    }
  );
});
