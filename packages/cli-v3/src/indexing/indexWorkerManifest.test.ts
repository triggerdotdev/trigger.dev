import { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { UncaughtExceptionError } from "@trigger.dev/core/v3/errors";
import type { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { describe, expect, it, type MockInstance, vi } from "vitest";
import {
  INDEX_WORKER_TIMEOUT_MESSAGE,
  indexDeployBundle,
  indexWorkerManifest,
} from "./indexWorkerManifest.js";

const INDEX_COMPLETE = {
  type: "INDEX_COMPLETE",
  payload: {
    manifest: {
      configPath: "trigger.config.ts",
      tasks: [],
      workerEntryPoint: "worker.mjs",
      runtime: "node",
    },
    importErrors: [],
  },
};

const UNCAUGHT_EXCEPTION = {
  type: "UNCAUGHT_EXCEPTION",
  payload: {
    error: { name: "Error", message: "thrown at import" },
    origin: "uncaughtException",
  },
};

describe("indexWorkerManifest", () => {
  // Catches: a missing Bun binary crashing `trigger dev` and `trigger deploy` with an unhandled
  // spawn ENOENT instead of rejecting, so callers can report or skip it
  it("rejects with a readable error when the bun binary can't be started", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
    vi.stubEnv("BUN_INSTALL", join(dir, "no-bun-here"));

    try {
      await expect(
        indexWorkerManifest({
          runtime: "bun-1.4",
          indexWorkerPath: join(dir, "index-worker.mjs"),
          buildManifestPath: join(dir, "build.json"),
          env: { PATH: process.env.PATH },
          cwd: dir,
        })
      ).rejects.toThrow(/bun runtimes need Bun installed locally/);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // characterization: dev, deploy and skill discovery run a bun worker on the runtime's Bun
  // (execPathForRuntime), here the one BUN_INSTALL names
  it.skipIf(process.platform === "win32")(
    "runs a bun worker on the runtime's Bun by default",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
      const runtimeBun = await writeRecordingBun(join(dir, "bun-install", "bin", "bun"));
      vi.stubEnv("BUN_INSTALL", join(dir, "bun-install"));
      const indexWorkerPath = join(dir, "index-worker.mjs");

      try {
        await expect(
          indexWorkerManifest({
            runtime: "bun-1.4",
            indexWorkerPath,
            buildManifestPath: join(dir, "build.json"),
            env: { PATH: process.env.PATH },
            cwd: dir,
          })
        ).rejects.toThrow("Worker exited with code 1");

        expect(recordedCalls(runtimeBun)).toEqual([indexWorkerPath]);
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  // Catches: trigger build's index worker run by whichever bun the worker env's PATH finds, not the
  // one it checked
  it.skipIf(process.platform === "win32")("runs the worker on execPath when given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
    const runtimeBun = await writeRecordingBun(join(dir, "bun-install", "bin", "bun"));
    const checkedBun = await writeRecordingBun(join(dir, "checked", "bun"));
    vi.stubEnv("BUN_INSTALL", join(dir, "bun-install"));
    const indexWorkerPath = join(dir, "index-worker.mjs");

    try {
      await expect(
        indexWorkerManifest({
          runtime: "bun-1.4",
          execPath: checkedBun,
          indexWorkerPath,
          buildManifestPath: join(dir, "build.json"),
          env: { PATH: process.env.PATH },
          cwd: dir,
        })
      ).rejects.toThrow("Worker exited with code 1");

      expect(recordedCalls(checkedBun)).toEqual([indexWorkerPath]);
      expect(recordedCalls(runtimeBun)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // characterization: dev, deploy's in-image indexer and skill discovery settle on the worker's
  // first report and kill it, without waiting for it to exit. Checked on the worker's "exit" event,
  // what a caller observes: a pid probe races the OS, which on Windows can end the killed worker
  // before node delivers "exit".
  it("by default settles on the first report, before the killed worker has exited", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
    const { kill, hasExited } = watchKilledWorkerExit();

    try {
      const { workerPath } = await writeReportingWorker(dir, INDEX_COMPLETE);

      const manifest = await indexWorkerManifest({
        runtime: "node",
        indexWorkerPath: workerPath,
        buildManifestPath: join(dir, "build.json"),
        env: { PATH: process.env.PATH },
        cwd: dir,
      });

      // Read synchronously: any await here would let the worker's "exit" arrive first
      const exitedWhenSettled = hasExited();
      expect(manifest.configPath).toBe("trigger.config.ts");
      expect(exitedWhenSettled).toBe(false);

      // It was killed all the same, not left running
      const pid = killedWorkerPid(kill);
      await expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      await reapWorkers(kill);
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: settling while the killed worker is still alive. Its cwd is the directory the caller
  // removes next (trigger build's staging copy), which Windows refuses to delete until it exits.
  it.each([
    { status: "fulfilled", message: INDEX_COMPLETE },
    {
      status: "rejected",
      message: {
        type: "TASKS_FAILED_TO_INDEX",
        payload: { collisions: [{ id: "task", filePaths: ["a.ts", "b.ts"] }] },
      },
    },
  ])(
    "with waitForExit, is $status only once the worker has exited",
    async ({ status, message }) => {
      const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));

      try {
        const { workerPath, readWorkerPid } = await writeReportingWorker(dir, message);

        const [settled] = await Promise.allSettled([
          indexWorkerManifest({
            runtime: "node",
            indexWorkerPath: workerPath,
            buildManifestPath: join(dir, "build.json"),
            env: { PATH: process.env.PATH },
            cwd: dir,
            waitForExit: true,
          }),
        ]);

        // Read synchronously: any await here would let the event loop reap the worker first
        const isWorkerRunning = isRunning(readWorkerPid());
        expect(settled.status).toBe(status);
        expect(isWorkerRunning).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  // Catches: trigger build passing where deploy fails, when a later report overwrites the first
  // one held for the worker's exit. The default rows are characterization: they pass on the base.
  it.each(
    [
      {
        sequence: "an uncaught exception, then a complete index",
        messages: [UNCAUGHT_EXCEPTION, INDEX_COMPLETE],
        expected: { status: "rejected", isUncaughtException: true },
      },
      {
        sequence: "two complete indexes",
        messages: [indexComplete("a"), indexComplete("b")],
        expected: { status: "fulfilled", configPath: "a" },
      },
    ].flatMap((row) => [false, true].map((waitForExit) => ({ ...row, waitForExit })))
  )(
    "keeps the first report of $sequence (waitForExit: $waitForExit)",
    async ({ messages, expected, waitForExit }) => {
      const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));

      try {
        const { workerPath, readWorkerPid } = await writeReportingWorker(dir, ...messages);

        const [settled] = await Promise.allSettled([
          indexWorkerManifest({
            runtime: "node",
            indexWorkerPath: workerPath,
            buildManifestPath: join(dir, "build.json"),
            env: { PATH: process.env.PATH },
            cwd: dir,
            waitForExit,
          }),
        ]);

        expect({
          status: settled.status,
          ...(settled.status === "fulfilled"
            ? { configPath: settled.value.configPath }
            : { isUncaughtException: settled.reason instanceof UncaughtExceptionError }),
        }).toEqual(expected);

        await expect.poll(() => isRunning(readWorkerPid()), { timeout: 5_000 }).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe("indexWorkerManifest's timeout", () => {
  const timeoutMs = 100;

  // Catches: trigger build removing the staging copy while the timed-out worker still runs in it
  it("with waitForExit, rejects once the timed-out worker has exited", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));

    const { workerPath } = await writeReportingWorker(dir);
    // Calls through: only records which worker the timeout killed
    const kill = vi.spyOn(ChildProcess.prototype, "kill");

    try {
      const settled = await settledWithin(
        indexWorkerManifest({
          runtime: "node",
          indexWorkerPath: workerPath,
          buildManifestPath: join(dir, "build.json"),
          env: { PATH: process.env.PATH },
          cwd: dir,
          waitForExit: true,
          timeoutMs,
        })
      );

      // Read synchronously: any await here would let the event loop reap the worker first
      const isWorkerRunning = isRunning(killedWorkerPid(kill));
      expect(settled).toMatchObject({
        status: "rejected",
        reason: { message: INDEX_WORKER_TIMEOUT_MESSAGE },
      });
      expect(isWorkerRunning).toBe(false);
    } finally {
      await reapWorkers(kill);
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: trigger build hanging when the timed-out worker can't be killed, since node emits the
  // kill's "error" synchronously and nothing was held for it to release. The default row is
  // characterization: it passes on the base.
  it.each([false, true])(
    "rejects when the timed-out worker can't be killed (waitForExit: %s)",
    async (waitForExit) => {
      const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
      const { workerPath } = await writeReportingWorker(dir);
      // The OS boundary: a kill refused with EPERM, which node reports as a synchronous "error"
      const failingKill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
        this: ChildProcess
      ) {
        this.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
        return false;
      });

      try {
        const settled = await settledWithin(
          indexWorkerManifest({
            runtime: "node",
            indexWorkerPath: workerPath,
            buildManifestPath: join(dir, "build.json"),
            env: { PATH: process.env.PATH },
            cwd: dir,
            waitForExit,
            timeoutMs,
          })
        );

        expect(settled).toMatchObject({
          status: "rejected",
          reason: { message: INDEX_WORKER_TIMEOUT_MESSAGE },
        });
      } finally {
        await reapWorkers(failingKill);
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe("indexDeployBundle", () => {
  // characterization: what deploy's index step (managed-index-controller.ts) gave the index worker
  // before it called indexDeployBundle, read from inside the worker: its runtime, its env, the build
  // manifest's node options and OTel import hooks, and its output reaching the handlers
  it.each([
    {
      name: "a loader, conditions and OTel hooks",
      manifest: {
        customConditions: ["custom-condition"],
        otelImportHook: { include: ["openai", "pg"], exclude: ["fs"] },
      },
      expected: (loaderUrl: string) => ({
        NODE_OPTIONS: `--import=${loaderUrl} --conditions=custom-condition`,
        OTEL_IMPORT_HOOK_INCLUDES: "openai,pg",
        OTEL_IMPORT_HOOK_EXCLUDES: "fs",
      }),
    },
    {
      name: "none of them",
      manifest: { loaderEntryPoint: undefined },
      expected: () => ({ NODE_OPTIONS: "" }),
    },
  ])("forks the index worker as deploy did, with $name", async ({ manifest, expected }) => {
    const dir = await mkdtemp(join(tmpdir(), "trigger-index-"));
    const loaderPath = join(dir, "loader.mjs");
    const seenPath = join(dir, "seen.json");
    // The worker's NODE_OPTIONS start from this process's own
    vi.stubEnv("NODE_OPTIONS", "");

    try {
      await writeFile(loaderPath, "");
      const workerPath = join(dir, "index-worker.mjs");
      await writeFile(
        workerPath,
        [
          `import { writeFileSync } from "node:fs";`,
          `const { FROM_ENV, NODE_OPTIONS, OTEL_IMPORT_HOOK_INCLUDES, OTEL_IMPORT_HOOK_EXCLUDES,`,
          `  TRIGGER_BUILD_MANIFEST_PATH, TRIGGER_INDEXING, PATH } = process.env;`,
          `writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ execPath: process.execPath,`,
          `  env: { FROM_ENV, NODE_OPTIONS, OTEL_IMPORT_HOOK_INCLUDES, OTEL_IMPORT_HOOK_EXCLUDES,`,
          `    TRIGGER_BUILD_MANIFEST_PATH, TRIGGER_INDEXING, hasPath: PATH !== undefined } }));`,
          `process.stdout.write("to-stdout");`,
          `process.stderr.write("to-stderr");`,
          `process.send(${JSON.stringify({ ...INDEX_COMPLETE, version: "v1" })});`,
          `setInterval(() => {}, 1000);`,
        ].join("\n")
      );
      const stdout: string[] = [];
      const stderr: string[] = [];

      const workerManifest = await indexDeployBundle(
        {
          runtime: "node",
          indexWorkerEntryPoint: workerPath,
          loaderEntryPoint: loaderPath,
          ...manifest,
        } as unknown as BuildManifest,
        {
          buildManifestPath: "./build.json",
          env: { FROM_ENV: "from-env" },
          handleStdout: (data) => stdout.push(data),
          handleStderr: (data) => stderr.push(data),
        }
      );

      expect(workerManifest.configPath).toBe("trigger.config.ts");
      expect(JSON.parse(readFileSync(seenPath, "utf8"))).toEqual({
        execPath: process.execPath,
        env: {
          FROM_ENV: "from-env",
          TRIGGER_BUILD_MANIFEST_PATH: "./build.json",
          TRIGGER_INDEXING: "1",
          hasPath: false,
          ...expected(pathToFileURL(loaderPath).href),
        },
      });
      await expect.poll(() => stdout.join("")).toBe("to-stdout");
      await expect.poll(() => stderr.join("")).toBe("to-stderr");
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

type KillSpy = MockInstance<ChildProcess["kill"]>;

/**
 * The pid of the worker the code under test killed, taken from the ChildProcess rather than the
 * stub's pid file: a timeout shorter than node's startup kills the worker before it writes one.
 */
function killedWorkerPid(kill: KillSpy) {
  const pid = (kill.mock.contexts[0] as ChildProcess | undefined)?.pid;
  expect(pid, "the worker was never killed").toBeTypeOf("number");
  return pid!;
}

/**
 * Calls through to `kill`, and listens for the "exit" of the worker it kills from then on, before
 * the code under test settles on it. `hasExited` says whether that "exit" has been emitted.
 */
function watchKilledWorkerExit() {
  const originalKill = ChildProcess.prototype.kill;
  let exited = false;
  const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
    this: ChildProcess,
    ...args
  ) {
    this.once("exit", () => {
      exited = true;
    });
    return originalKill.apply(this, args);
  });

  return { kill, hasExited: () => exited };
}

/**
 * Kills the stub workers a refused kill, or a failed case, left running, restores the spy, and waits
 * until they are gone. The pids are read first: `mockRestore()` forgets the workers it recorded.
 */
async function reapWorkers(kill: KillSpy) {
  const pids = (kill.mock.contexts as ChildProcess[]).map((child) => child.pid!);
  try {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited
      }
    }
  } finally {
    kill.mockRestore();
  }

  expect(pids, "no timed-out worker was recorded to reap").not.toHaveLength(0);
  await expect.poll(() => pids.filter(isRunning), { timeout: 5_000 }).toEqual([]);
}

/**
 * Settles with `promise`, or fails the test if it hasn't settled within `deadlineMs`, which stays
 * under vitest's 5 s test timeout so the failure names the hang.
 */
async function settledWithin<T>(promise: Promise<T>, deadlineMs = 2_000) {
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.allSettled([promise]).then(([settled]) => settled),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error(`did not settle within ${deadlineMs}ms`)),
          deadlineMs
        );
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

function indexComplete(configPath: string) {
  return {
    ...INDEX_COMPLETE,
    payload: {
      ...INDEX_COMPLETE.payload,
      manifest: { ...INDEX_COMPLETE.payload.manifest, configPath },
    },
  };
}

/**
 * A worker that reports each of `messages` back to back, then stays alive until killed, as the
 * real worker can. With no messages it never reports.
 */
async function writeReportingWorker(dir: string, ...messages: object[]) {
  const pidFile = join(dir, "worker.pid");
  const workerPath = join(dir, "index-worker.mjs");
  await writeFile(
    workerPath,
    [
      `import { writeFileSync } from "node:fs";`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      ...messages.map(
        (message) => `process.send(${JSON.stringify({ ...message, version: "v1" })});`
      ),
      `setInterval(() => {}, 1000);`,
    ].join("\n")
  );

  return { workerPath, readWorkerPid: () => Number(readFileSync(pidFile, "utf8")) };
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A bun that records the script it was asked to run (its last argument, after any execArgv) and
// exits 1 without reporting
async function writeRecordingBun(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `#!/bin/sh\nfor script; do :; done\necho "$script" >> '${path}.calls'\nexit 1\n`,
    { mode: 0o755 }
  );
  return path;
}

function recordedCalls(path: string) {
  const callsFile = `${path}.calls`;
  return existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
}
