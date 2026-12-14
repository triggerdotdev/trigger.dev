import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { createRedisClient } from "@internal/redis";
import { hasStoreWaitpoints } from "@internal/run-store";
import { BatchId } from "@trigger.dev/core/v3/isomorphic";
import { PrismaClient } from "@trigger.dev/database";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, vi } from "vitest";
import {
  newFriendlyId,
  setupBatchParent,
  storeBatchHarness,
  triggerItem,
  type BatchParent,
  type StoreBatchHarness,
} from "./utils/storeBatchHarness.js";
import { dequeueAndStart, triggerRun } from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 120_000 });

// The two statements the waitpoint store's run marker issues on the run's Postgres writer.
const MARKER_READ =
  /^SELECT "public"\."TaskRun"\."id", "public"\."TaskRun"\."annotations" FROM "public"\."TaskRun" WHERE/;
const MARKER_WRITE = /UPDATE "TaskRun"\s+SET "annotations" =/;
const EDGE_DELETE = /^DELETE FROM "public"\."TaskRunWaitpoint"/;
// The Postgres lookup of a run's associated RUN waitpoint by its back-pointer.
const ASSOCIATION_READ =
  /^SELECT "public"\."Waitpoint"\."id", "public"\."Waitpoint"\."completedByTaskRunId" FROM "public"\."Waitpoint" WHERE/;

/** Executes every queued child on `h.engine` until the parent resumes, then finishes the parent. */
async function runBatchToCompletion(h: StoreBatchHarness, b: BatchParent) {
  const { engine, prisma, env } = h;
  await prisma.batchTaskRun.update({
    where: { id: b.batchId },
    data: { successfulRunCount: b.count },
  });
  const deadline = performance.now() + 30_000;
  let data = await engine.getRunExecutionData({ runId: b.parent.id });
  while (data?.snapshot.executionStatus !== "EXECUTING" && performance.now() < deadline) {
    const dequeued = await engine.dequeueFromWorkerQueue({
      consumerId: "children",
      workerQueue: "main",
      blockingPopTimeoutSeconds: 0.2,
    });
    for (const message of dequeued) {
      const attempt = await engine.startRunAttempt({
        runId: message.run.id,
        snapshotId: message.snapshot.id,
      });
      await engine.completeRunAttempt({
        runId: message.run.id,
        snapshotId: attempt.snapshot.id,
        completion: { id: message.run.id, ok: true, output: "{}", outputType: "application/json" },
      });
    }
    await engine.tryCompleteBatch({ batchId: b.batchId, organizationId: env.organization.id });
    data = await engine.getRunExecutionData({ runId: b.parent.id });
  }
  expect(data?.snapshot.executionStatus, "parent never resumed").toBe("EXECUTING");
  expect(data!.completedWaitpoints.filter((w) => w.type === "RUN")).toHaveLength(b.count);
  await engine.completeRunAttempt({
    runId: b.parent.id,
    snapshotId: data!.snapshot.id,
    completion: { id: b.parent.id, ok: true, output: "{}", outputType: "application/json" },
  });
}

function loggingPrisma(url: string) {
  const prisma = new PrismaClient({
    datasources: { db: { url } },
    log: [{ emit: "event", level: "query" }],
  });
  const seen: string[] = [];
  const params: string[] = [];
  prisma.$on("query", (e) => {
    seen.push(e.query);
    params.push(e.params);
  });
  return { prisma, seen, params };
}

/** Counts the marker UPDATEs each engine (process) issues. */
function countMarkWrites(h: StoreBatchHarness) {
  const markWrites = { producer: 0, engine: 0 };
  for (const name of ["producer", "engine"] as const) {
    const runStore = h[name].runStore;
    const mark = runStore.markRunWaitpointsOnStore.bind(runStore);
    runStore.markRunWaitpointsOnStore = async (runId: string) => {
      markWrites[name]++;
      return mark(runId);
    };
  }
  return markWrites;
}

describe("waitpoint store run marker", () => {
  // Catches: the marker written by an UPDATE per child, re-read from the run's Postgres primary by
  // every run-keyed routing decision, or UPDATEd again by every process that admits the parent.
  containerTest(
    "marks a batched child in its INSERT only, and a waiting parent at most once per process",
    async ({ postgresContainer, redisOptions }) => {
      const { prisma, seen, params } = loggingPrisma(postgresContainer.getConnectionUri());
      const isMarkerSql = (q: string) => MARKER_READ.test(q) || MARKER_WRITE.test(q);
      let env: StoreBatchHarness["env"] | undefined;
      const totals: { writes: number; reads: number }[] = [];
      try {
        for (const n of [2, 6]) {
          // Two engines with separate memory: `producer` triggers (the API process), `engine`
          // executes and completes (the worker process).
          const h = await storeBatchHarness(prisma, redisOptions, { env });
          env = h.env;
          const markWrites = countMarkWrites(h);
          try {
            const start = seen.length;
            const b = await setupBatchParent(h, n);
            const children = [];
            for (let i = 0; i < n; i++) children.push(await triggerItem(h, h.producer, b, i));

            // Each child carries the marker from its INSERT. The parent was minted unmarked and was
            // marked by its first store wait.
            for (const child of children) {
              const row = await prisma.taskRun.findUniqueOrThrow({ where: { id: child.id } });
              expect(hasStoreWaitpoints(row.annotations), "child marked at mint").toBe(true);
            }
            const parentRow = await prisma.taskRun.findUniqueOrThrow({
              where: { id: b.parent.id },
            });
            expect(hasStoreWaitpoints(parentRow.annotations), "parent marked at first wait").toBe(
              true
            );

            await runBatchToCompletion(h, b);

            // No marker statement names a child: not at creation, admission or completion.
            const childMarkerSql = seen
              .slice(start)
              .filter(
                (q, i) => isMarkerSql(q) && children.some((c) => params[start + i]!.includes(c.id))
              );
            expect(childMarkerSql, "marker SQL for a child after its INSERT").toEqual([]);
            // A store child's RUN waitpoint has no Postgres row, so its completion doesn't look for one.
            const childAssociationReads = seen
              .slice(start)
              .filter(
                (q, i) =>
                  ASSOCIATION_READ.test(q) &&
                  children.some((c) => params[start + i]!.includes(c.id))
              );
            expect(childAssociationReads, "Postgres association reads for store children").toEqual(
              []
            );
            expect(
              markWrites.producer,
              "parent marker UPDATEs on the producer"
            ).toBeLessThanOrEqual(1);
            expect(markWrites.engine, "parent marker UPDATEs on the worker").toBeLessThanOrEqual(1);

            totals.push({
              writes: seen.slice(start).filter((q) => MARKER_WRITE.test(q)).length,
              reads: seen.slice(start).filter((q) => MARKER_READ.test(q)).length,
            });
          } finally {
            await h.close();
          }
        }
      } finally {
        await prisma.$disconnect();
      }
      console.log("batch marker SQL", JSON.stringify(totals));
      // Nothing scales with the child count.
      expect(totals[0], `marker SQL grew with the child count: ${JSON.stringify(totals)}`).toEqual(
        totals[1]
      );
      expect(totals[1]!.writes, "one marker UPDATE per admitting process").toBeLessThanOrEqual(2);
      expect(totals[1]!.reads, "marker reads for the parent's resume").toBeLessThanOrEqual(2);
    }
  );

  // Catches: a failing store association probe before the terminal write refusing the completion.
  containerTest(
    "completes a store child when its pre-write association lookup fails",
    async ({ postgresContainer, redisOptions }) => {
      const { prisma } = loggingPrisma(postgresContainer.getConnectionUri());
      const h = await storeBatchHarness(prisma, redisOptions);
      try {
        const b = await setupBatchParent(h, 1);
        const child = await triggerItem(h, h.producer, b, 0);
        const waitpoints = h.engine.waitpointSystem;
        const resolve = waitpoints.resolveAssociatedRunWaitpointId.bind(waitpoints);
        let failed = 0;
        waitpoints.resolveAssociatedRunWaitpointId = async (params) => {
          if (params.runId === child.id && failed === 0) {
            failed++;
            throw new Error("injected MemoryDB failure");
          }
          return resolve(params);
        };
        await runBatchToCompletion(h, b);
        expect(failed, "the pre-write lookup was attempted").toBe(1);
        const row = await prisma.taskRun.findUniqueOrThrow({ where: { id: child.id } });
        expect(row.status).toBe("COMPLETED_SUCCESSFULLY");
      } finally {
        await h.close();
        await prisma.$disconnect();
      }
    }
  );

  // Catches: a run minted before the flip never getting marked at its first store wait (its store
  // edges would be invisible to its cleanup), or a process UPDATEing it again per child.
  containerTest(
    "marks a run minted before the flip once, at its first store wait",
    async ({ postgresContainer, redisOptions }) => {
      const { prisma, seen } = loggingPrisma(postgresContainer.getConnectionUri());
      const h = await storeBatchHarness(prisma, redisOptions);
      const markWrites = countMarkWrites(h);
      try {
        h.setStoreEnabled(false);
        const parent = await triggerRun(h.engine, h.env, prisma, {
          friendlyId: newFriendlyId(),
          taskIdentifier: "parent-task",
        });
        const before = await prisma.taskRun.findUniqueOrThrow({ where: { id: parent.id } });
        expect(hasStoreWaitpoints(before.annotations), "pre-flip run minted unmarked").toBe(false);
        h.setStoreEnabled(true);
        await dequeueAndStart(h.engine, `parent-${parent.id}`);

        const start = seen.length;
        const { id: batchId, friendlyId } = BatchId.generate();
        await prisma.batchTaskRun.create({
          data: {
            id: batchId,
            friendlyId,
            runtimeEnvironmentId: h.env.id,
            runCount: 3,
            batchVersion: "runengine:v2",
            successfulRunCount: 0,
          },
        });
        const header = await h.engine.blockRunWithCreatedBatch({
          runId: parent.id,
          batchId,
          environmentId: h.env.id,
          projectId: h.env.project.id,
          organizationId: h.env.organization.id,
        });
        const b: BatchParent = { parent, batchId, headerId: header!.id, count: 3 };
        for (let i = 0; i < 3; i++) await triggerItem(h, h.producer, b, i);
        await runBatchToCompletion(h, b);

        const after = await prisma.taskRun.findUniqueOrThrow({ where: { id: parent.id } });
        expect(hasStoreWaitpoints(after.annotations), "marked at its first store wait").toBe(true);
        // Each process that admits it UPDATEs it at most once, however many children it has.
        expect(markWrites.producer, "marker UPDATEs on the producer").toBeLessThanOrEqual(1);
        expect(markWrites.engine, "marker UPDATEs on the worker").toBeLessThanOrEqual(1);
        expect(seen.slice(start).filter((q) => MARKER_WRITE.test(q)).length).toBeGreaterThan(0);
      } finally {
        await h.close();
        await prisma.$disconnect();
      }
    }
  );

  // Catches: a run that never waits being marked at mint, and its completion then consulting the
  // waitpoint store (9 round trips, the first before the FINISHED write) and failing whenever the
  // store is unavailable, for a run that never used it.
  containerTest(
    "a run that never waits is not marked and completes without the waitpoint store",
    async ({ postgresContainer, redisOptions }) => {
      const { prisma, seen } = loggingPrisma(postgresContainer.getConnectionUri());
      // Round trips that touch the waitpoint store's keys. Commands a script runs are not round trips.
      const storeCommands: string[] = [];
      const monitorClient = createRedisClient(redisOptions);
      const monitor = await monitorClient.monitor();
      monitor.on("monitor", (_time: string, args: string[], source: string) => {
        if (source === "lua") return;
        if (args.some((a) => typeof a === "string" && a.startsWith("wp:v1"))) {
          storeCommands.push(String(args[0]).toLowerCase());
        }
      });
      const h = await storeBatchHarness(prisma, redisOptions);
      const results: Record<
        "success" | "failure" | "cancel",
        {
          sql: number;
          markerReads: number;
          markerWrites: number;
          edgeDeletes: number;
          storeCommands: string[];
          producerStoreCommands: number;
        }
      > = {} as never;
      try {
        for (const outcome of ["success", "failure", "cancel"] as const) {
          // The organization's store is on throughout. Minted and completed on the producer, whose
          // every waitpoint store command now fails: the store is unavailable.
          const run = await triggerRun(h.producer, h.env, prisma, {
            friendlyId: newFriendlyId(),
            taskIdentifier: "child-task",
          });
          const minted = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
          expect(hasStoreWaitpoints(minted.annotations), "not marked at mint").toBe(false);
          const attempt = await dequeueAndStart(h.producer, `solo-${run.id}`);
          await sleep(300);
          h.faults.arm({ at: 1, mode: "throw", from: true });
          const sqlStart = seen.length;
          const storeStart = storeCommands.length;
          if (outcome === "cancel") {
            await h.producer.cancelRun({ runId: run.id, reason: "test", finalizeRun: true });
            const data = await h.producer.getRunExecutionData({ runId: run.id });
            // Finalized in the same lock, so the association lookup and terminal cleanup ran too.
            expect(data?.snapshot.executionStatus, "cancel finalized").toBe("FINISHED");
          } else
            await h.producer.completeRunAttempt({
              runId: run.id,
              snapshotId: attempt.snapshot.id,
              completion:
                outcome === "success"
                  ? { id: run.id, ok: true, output: "{}", outputType: "application/json" }
                  : {
                      id: run.id,
                      ok: false,
                      error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "boom" },
                    },
            });
          await sleep(300);
          const producerStoreCommands = h.faults.commands;
          h.faults.disarm();
          const sql = seen.slice(sqlStart);
          results[outcome] = {
            sql: sql.length,
            markerReads: sql.filter((q) => MARKER_READ.test(q)).length,
            markerWrites: sql.filter((q) => MARKER_WRITE.test(q)).length,
            edgeDeletes: sql.filter((q) => EDGE_DELETE.test(q)).length,
            storeCommands: storeCommands.slice(storeStart),
            producerStoreCommands,
          };
          const done = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
          expect(done.status).toBe(
            { success: "COMPLETED_SUCCESSFULLY", failure: "CRASHED", cancel: "CANCELED" }[outcome]
          );
          expect(hasStoreWaitpoints(done.annotations), "not marked by completion").toBe(false);
          expect(await prisma.taskRunWaitpoint.count({ where: { taskRunId: run.id } })).toBe(0);
        }
      } finally {
        await h.close();
        monitorClient.disconnect();
        await prisma.$disconnect();
      }
      console.log("never-waiting run completion cost", JSON.stringify(results));
      for (const outcome of ["success", "failure", "cancel"] as const) {
        expect(results[outcome].markerWrites, `${outcome}: marker UPDATE`).toBe(0);
        expect(results[outcome].storeCommands, `${outcome}: store round trips`).toEqual([]);
        expect(results[outcome].producerStoreCommands, `${outcome}: store commands`).toBe(0);
      }
      // Success reuses its primary run read, taken under the run lock, for the marker answer.
      expect(results.success.markerReads, "success: marker reads").toBe(0);
      // Failure and cancel have no earlier primary run read to reuse: the first marker read that finds
      // the run unmarked is kept for the rest of the run lock.
      expect(results.failure.markerReads, "failure: marker reads").toBeLessThanOrEqual(1);
      expect(results.cancel.markerReads, "cancel: marker reads").toBeLessThanOrEqual(1);
    }
  );

  // Catches: the memory of marked runs leaking into an organization whose store is off.
  containerTest(
    "issues no marker SQL when the organization's store is off",
    async ({ postgresContainer, redisOptions }) => {
      const { prisma, seen } = loggingPrisma(postgresContainer.getConnectionUri());
      // An organization that never enabled the store, as the webapp resolves it.
      const h = await storeBatchHarness(prisma, redisOptions, { mayHaveMarkedRuns: () => false });
      try {
        h.setStoreEnabled(false);
        const b = await setupBatchParent(h, 3);
        const children = [];
        for (let i = 0; i < 3; i++) children.push(await triggerItem(h, h.producer, b, i));
        await runBatchToCompletion(h, b);
        expect(seen.filter((q) => MARKER_READ.test(q) || MARKER_WRITE.test(q))).toEqual([]);
        for (const run of [b.parent, ...children]) {
          const row = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
          expect(hasStoreWaitpoints(row.annotations)).toBe(false);
        }
      } finally {
        await h.close();
        await prisma.$disconnect();
      }
    }
  );
});
