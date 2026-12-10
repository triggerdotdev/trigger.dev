// Postgres block edges (TaskRunWaitpoint rows) of runs in a waitpoint-store org are cleaned up as
// with the store off. Unblocking a run deletes the edges it consumed; failure and cancellation delete
// all of the run's edges; a successful completion deletes none. A run that has used the store carries
// the store marker but can still hold Postgres edges: a token made before the flip, a legacy child
// reused by idempotency, or a wait registered while the flag was briefly off. The only edge left
// behind is the one the store-off path also leaves: a run that completes successfully while still
// blocked on a waitpoint that has not completed.

import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { hasStoreWaitpoints } from "@internal/run-store";
import { parseWaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import {
  newFriendlyId,
  storeBatchHarness,
  type StoreBatchHarness,
} from "./utils/storeBatchHarness.js";
import { dequeueAndStart, triggerRun } from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 120_000 });

async function startRun(h: StoreBatchHarness, taskIdentifier = "parent-task") {
  const run = await triggerRun(h.engine, h.env, h.prisma, {
    friendlyId: newFriendlyId(),
    taskIdentifier,
  });
  const attempt = await dequeueAndStart(h.engine, `start-${run.id}`);
  return { run, snapshotId: attempt.snapshot.id };
}

async function legacyToken(h: StoreBatchHarness) {
  const { waitpoint } = await h.engine.createManualWaitpoint({
    environmentId: h.env.id,
    projectId: h.env.project.id,
    organizationId: h.env.organization.id,
  });
  expect(parseWaitpointId(waitpoint.id).format, "a Postgres token").toBe("legacy");
  return waitpoint;
}

async function block(h: StoreBatchHarness, runId: string, waitpointId: string) {
  await h.engine.blockRunWithWaitpoint({
    runId,
    waitpoints: waitpointId,
    projectId: h.env.project.id,
    organizationId: h.env.organization.id,
  });
}

/** Waits for the run to be continued, then finishes it from its current snapshot. */
async function finishWhenExecuting(h: StoreBatchHarness, runId: string) {
  const data = await vi.waitFor(
    async () => {
      const d = await h.engine.getRunExecutionData({ runId });
      expect(d?.snapshot.executionStatus).toBe("EXECUTING");
      return d!;
    },
    { timeout: 15_000, interval: 100 }
  );
  await finish(h, runId, data.snapshot.id);
}

async function finish(h: StoreBatchHarness, runId: string, snapshotId: string) {
  const result = await h.engine.completeRunAttempt({
    runId,
    snapshotId,
    completion: { id: runId, ok: true, output: "{}", outputType: "application/json" },
  });
  expect(result.attemptStatus).toBe("RUN_FINISHED");
}

const edgeCount = (h: StoreBatchHarness, runId: string) =>
  h.prisma.taskRunWaitpoint.count({ where: { taskRunId: runId } });

async function isMarked(h: StoreBatchHarness, runId: string) {
  const row = await h.prisma.taskRun.findUniqueOrThrow({ where: { id: runId } });
  return hasStoreWaitpoints(row.annotations);
}

/** Marks a run as one that has used the store: only a store wait (or a store RUN child) marks it. */
async function markUsedStore(h: StoreBatchHarness, runId: string) {
  expect(await isMarked(h, runId), "a run is not marked before it uses the store").toBe(false);
  await h.engine.runStore.markRunWaitpointsOnStore(runId);
  expect(await isMarked(h, runId)).toBe(true);
}

type Mode = "storeOff" | "markedRun";
type Outcome = "success" | "failure" | "cancel";

// A DELETE of every edge of a run, as opposed to unblocking's delete of the named edges.
const isWholeRunEdgeDelete = (query: string) =>
  /^DELETE FROM "public"\."TaskRunWaitpoint"/.test(query) && !/"id" IN/.test(query);

/** A started run blocked on a pending Postgres token: with the store off, or marked with it on. */
async function blockedOnPendingToken(h: StoreBatchHarness, mode: Mode) {
  h.setStoreEnabled(false);
  const token = await legacyToken(h);
  const { run } = await startRun(h);
  if (mode === "markedRun") {
    h.setStoreEnabled(true);
    await markUsedStore(h, run.id);
  }
  await block(h, run.id, token.id);
  expect(await edgeCount(h, run.id)).toBe(1);
  const blocked = await h.engine.getRunExecutionData({ runId: run.id });
  expect(blocked?.snapshot.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");
  return { runId: run.id, snapshotId: blocked!.snapshot.id, token };
}

async function end(h: StoreBatchHarness, outcome: Outcome, runId: string, snapshotId: string) {
  if (outcome === "success") return finish(h, runId, snapshotId);
  if (outcome === "failure") {
    const result = await h.engine.completeRunAttempt({
      runId,
      snapshotId,
      completion: {
        id: runId,
        ok: false,
        error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "boom" },
      },
    });
    expect(result.attemptStatus).toBe("RUN_FINISHED");
    return;
  }
  await h.engine.cancelRun({ runId, organizationId: h.env.organization.id });
  // The worker winds down and reports the cancellation, which finishes the run.
  const pending = await h.engine.getRunExecutionData({ runId });
  expect(pending?.snapshot.executionStatus).toBe("PENDING_CANCEL");
  const result = await h.engine.completeRunAttempt({
    runId,
    snapshotId: pending!.snapshot.id,
    completion: {
      id: runId,
      ok: false,
      error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CANCELLED" },
    },
  });
  expect(result.snapshot.executionStatus).toBe("FINISHED");
}

describe("Postgres block edges of runs in a waitpoint-store org", () => {
  // Catches: a successful completion of a marked run deleting all of its Postgres edges where the
  // store-off path deletes none, or failure and cancellation no longer deleting them.
  containerTest(
    "a run that ends while blocked keeps or deletes its Postgres edges as with the store off",
    async ({ postgresContainer, redisOptions }) => {
      const prisma = new PrismaClient({
        datasources: { db: { url: postgresContainer.getConnectionUri() } },
        log: [{ emit: "event", level: "query" }],
      });
      const seen: string[] = [];
      prisma.$on("query", (e) => seen.push(e.query));
      const h = await storeBatchHarness(prisma, redisOptions);
      const results: Record<string, { wholeRunDeletes: number; edges: number }> = {};
      try {
        for (const outcome of ["success", "failure", "cancel"] as const) {
          for (const mode of ["storeOff", "markedRun"] as const) {
            const { runId, snapshotId } = await blockedOnPendingToken(h, mode);
            const start = seen.length;
            await end(h, outcome, runId, snapshotId);
            // Let completion's after-commit cleanup and its worker jobs settle.
            await new Promise((resolve) => setTimeout(resolve, 500));
            results[`${outcome}/${mode}`] = {
              wholeRunDeletes: seen.slice(start).filter(isWholeRunEdgeDelete).length,
              edges: await edgeCount(h, runId),
            };
            h.setStoreEnabled(true);
          }
        }
      } finally {
        await h.close();
        await prisma.$disconnect();
      }
      console.log("edges of a run that ends while blocked", JSON.stringify(results));
      // A successful completion deletes no edge, as with the store off. Failure and cancellation
      // delete them all (a marked run's failure may issue the delete more than once).
      expect(results["success/storeOff"]).toEqual({ wholeRunDeletes: 0, edges: 1 });
      expect(results["success/markedRun"]).toEqual({ wholeRunDeletes: 0, edges: 1 });
      for (const outcome of ["failure", "cancel"] as const) {
        for (const mode of ["storeOff", "markedRun"] as const) {
          expect(results[`${outcome}/${mode}`]!.edges, `${outcome}/${mode}: edges`).toBe(0);
          expect(
            results[`${outcome}/${mode}`]!.wholeRunDeletes,
            `${outcome}/${mode}: whole-run delete`
          ).toBeGreaterThan(0);
        }
      }
    }
  );

  // Catches: unblocking leaving the consumed Postgres edges behind for a run in a store org.
  containerTest(
    "unblocking deletes consumed Postgres edges in mixed legacy/store cases",
    async ({ postgresContainer, redisOptions }) => {
      const prisma = new PrismaClient({
        datasources: { db: { url: postgresContainer.getConnectionUri() } },
      });
      const h = await storeBatchHarness(prisma, redisOptions);
      const finished: string[] = [];
      try {
        // 1. Unmarked run from before the flip, blocked on a pre-flip token that completes after it.
        h.setStoreEnabled(false);
        const preFlip = await startRun(h);
        const preFlipToken = await legacyToken(h);
        await block(h, preFlip.run.id, preFlipToken.id);
        expect(await edgeCount(h, preFlip.run.id)).toBe(1);
        h.setStoreEnabled(true);
        expect(await isMarked(h, preFlip.run.id)).toBe(false);
        await h.engine.completeWaitpoint({
          id: preFlipToken.id,
          organizationId: h.env.organization.id,
        });
        await finishWhenExecuting(h, preFlip.run.id);
        finished.push(preFlip.run.id);

        // 2. A marked run blocked on a pre-flip token that completes before the run finishes.
        h.setStoreEnabled(false);
        const preFlipToken2 = await legacyToken(h);
        h.setStoreEnabled(true);
        const marked = await startRun(h);
        await markUsedStore(h, marked.run.id);
        await block(h, marked.run.id, preFlipToken2.id);
        expect(await edgeCount(h, marked.run.id)).toBe(1);
        await h.engine.completeWaitpoint({
          id: preFlipToken2.id,
          organizationId: h.env.organization.id,
        });
        await finishWhenExecuting(h, marked.run.id);
        finished.push(marked.run.id);

        // 3. A legacy child from before the flip, reused by a marked parent (idempotent attach).
        h.setStoreEnabled(false);
        const oldParent = await startRun(h);
        const child = await triggerRun(h.engine, h.env, prisma, {
          friendlyId: newFriendlyId(),
          taskIdentifier: "child-task",
          parentTaskRunId: oldParent.run.id,
          resumeParentOnCompletion: true,
        });
        const childWaitpoint = await prisma.waitpoint.findFirstOrThrow({
          where: { completedByTaskRunId: child.id },
        });
        await block(h, oldParent.run.id, childWaitpoint.id);
        h.setStoreEnabled(true);
        const reusingParent = await triggerRun(h.engine, h.env, prisma, {
          friendlyId: newFriendlyId(),
          taskIdentifier: "parent-task",
        });
        // The child is still queued alongside the new parent; start both, in whichever order.
        const started = new Map<string, string>();
        for (let i = 0; i < 2; i++) {
          const attempt = await dequeueAndStart(h.engine, `start-${i}-${reusingParent.id}`);
          started.set(attempt.run.id, attempt.snapshot.id);
        }
        await markUsedStore(h, reusingParent.id);
        const reused = await h.engine.getOrCreateRunWaitpoint({
          runId: child.id,
          projectId: h.env.project.id,
          environmentId: h.env.id,
          organizationId: h.env.organization.id,
          blockingParentRunId: reusingParent.id,
        });
        expect(reused.id, "the child's Postgres waitpoint is reused").toBe(childWaitpoint.id);
        await block(h, reusingParent.id, reused.id);
        expect(await edgeCount(h, reusingParent.id)).toBe(1);
        await finish(h, child.id, started.get(child.id)!);
        finished.push(child.id);
        await finishWhenExecuting(h, oldParent.run.id);
        await finishWhenExecuting(h, reusingParent.id);
        finished.push(oldParent.run.id, reusingParent.id);

        // 4. The flag flips off mid-run: a marked run waits on a token made while it is off,
        // the token completes while it is off, and the run finishes after it is back on.
        const flipped = await startRun(h);
        await markUsedStore(h, flipped.run.id);
        h.setStoreEnabled(false);
        const offToken = await legacyToken(h);
        await block(h, flipped.run.id, offToken.id);
        await h.engine.completeWaitpoint({
          id: offToken.id,
          organizationId: h.env.organization.id,
        });
        await vi.waitFor(
          async () =>
            expect(
              (await h.engine.getRunExecutionData({ runId: flipped.run.id }))?.snapshot
                .executionStatus
            ).toBe("EXECUTING"),
          { timeout: 15_000, interval: 100 }
        );
        h.setStoreEnabled(true);
        await finishWhenExecuting(h, flipped.run.id);
        finished.push(flipped.run.id);

        // 5. A marked run blocked while the flag is off, unblocked after it is back on.
        const flippedBlocked = await startRun(h);
        await markUsedStore(h, flippedBlocked.run.id);
        h.setStoreEnabled(false);
        const offPending = await legacyToken(h);
        await block(h, flippedBlocked.run.id, offPending.id);
        h.setStoreEnabled(true);
        await h.engine.completeWaitpoint({
          id: offPending.id,
          organizationId: h.env.organization.id,
        });
        await finishWhenExecuting(h, flippedBlocked.run.id);
        finished.push(flippedBlocked.run.id);

        for (const runId of finished) {
          expect(await edgeCount(h, runId), `TaskRunWaitpoint rows left on ${runId}`).toBe(0);
        }
        expect(await prisma.taskRunWaitpoint.count()).toBe(0);
      } finally {
        await h.close();
        await prisma.$disconnect();
      }
    }
  );
});
