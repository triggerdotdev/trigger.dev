import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachinePresetResources, WorkerManifest } from "@trigger.dev/core/v3";
import { describe, expect, it } from "vitest";
import { TaskRunProcessPool } from "./taskRunProcessPool.js";

describe("TaskRunProcessPool", () => {
  // Catches: a run that ends while its cancel is pending handing its process to the next run,
  // which is then killed when the cancel finishes.
  it("doesn't reuse a process that is being cancelled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "task-run-process-pool-"));
    const pool = new TaskRunProcessPool({ env: {}, cwd: dir, enableProcessReuse: true });
    try {
      const entryPoint = join(dir, "child.mjs");
      // Takes a second to answer a cancel, like a task with a slow onCancel hook.
      await writeFile(
        entryPoint,
        `process.on("message", ({ id, message }) => {
          const ack = () => process.send({ type: "ACK", id, message: {} });
          setTimeout(ack, message.type === "CANCEL" ? 1000 : 0);
        });\n`
      );
      const getProcess = () =>
        pool.getProcess(
          {
            runtime: "node",
            workerEntryPoint: entryPoint,
            configEntryPoint: entryPoint,
            otelImportHook: {},
          } as unknown as WorkerManifest,
          { id: "worker-1", version: "1", contentHash: "hash" },
          { cpu: 1, memory: 1 } as MachinePresetResources
        );

      const first = await getProcess();
      const cancelling = first.taskRunProcess.cancel();
      await pool.returnProcess(first.taskRunProcess, "1");

      const second = await getProcess();
      expect(second.isReused).toBe(false);
      expect(second.taskRunProcess).not.toBe(first.taskRunProcess);

      await cancelling;
      expect(first.taskRunProcess.isHealthy).toBe(false);
      expect(second.taskRunProcess.isHealthy).toBe(true);
    } finally {
      await pool.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Catches: dev task processes counting out-of-memory kills in the cgroup they share, so one
  // task's kill would fail another task's unrelated SIGKILL as out of memory.
  it("creates task processes without out-of-memory kill detection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "task-run-process-pool-"));
    const pool = new TaskRunProcessPool({ env: {}, cwd: dir, enableProcessReuse: false });
    let pid: number | undefined;
    try {
      const entryPoint = join(dir, "child.mjs");
      await writeFile(entryPoint, "setInterval(() => {}, 1000);\n");
      const { taskRunProcess } = await pool.getProcess(
        {
          runtime: "node",
          workerEntryPoint: entryPoint,
          configEntryPoint: entryPoint,
          otelImportHook: {},
        } as unknown as WorkerManifest,
        { id: "worker-1", version: "1", contentHash: "hash" },
        { cpu: 1, memory: 1 } as MachinePresetResources
      );

      pid = taskRunProcess.pid;

      expect(taskRunProcess.options.oomKillCounter).toBeUndefined();
    } finally {
      if (pid) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  });
});
