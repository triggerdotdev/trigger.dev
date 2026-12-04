// A parent blocked on a batch of RUN children carries every child's output in its completed
// waitpoints. The snapshot reads that do not need them must not re-read those outputs: heartbeatRun
// (status only) and the since-lookup of getSnapshotsSince (createdAt only). The reads that do need
// them (the runner's resume payload) still return every output, and read each child's output once.
// Real Postgres and Redis, a real RunEngine, and the production completed-waitpoint resolver
// wiring. The reads are counted by a real PostgresRunStore subclass.
import { keyedWaitpointTest as containerTest } from "./utils/keyedWaitpointTest.js";
import {
  PostgresRunStore,
  RedisSnapshotStore,
  SnapshotResidencyResolver,
  TaskRunExecutionSnapshotStore,
  type SnapshotStoreDial,
} from "@internal/run-store";
import { generateRunOpsId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "@internal/redis";
import { describe, expect, vi } from "vitest";
import { createStoreRunCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import { makeEngine } from "./utils/storeRunWaitpointLifecycleFixtures.js";
import { itemPayload, setupBatchParent, triggerItem } from "./utils/storeBatchHarness.js";
import type { RunEngine } from "../index.js";

vi.setConfig({ testTimeout: 180_000 });

const CHILDREN = 4;

type Config = { label: string; dial: SnapshotStoreDial; storeEnabled: boolean };

const configs: Config[] = [
  { label: "redis-primary run, waitpoint store on", dial: "redis-only", storeEnabled: true },
  { label: "postgres run, waitpoint store on", dial: "off", storeEnabled: true },
  { label: "postgres run, waitpoint store off", dial: "off", storeEnabled: false },
];

type Reads = {
  // Reads of the children's run outputs: findRunsByIds with `output` selected.
  childOutputReads: number;
  // Completed waitpoint rows loaded from Postgres for the parent: by its snapshot relation, or
  // by reading the children's waitpoints.
  waitpointRowsLoaded: number;
};

type Read =
  | { kind: "childOutputs"; runIds: string[] }
  | { kind: "snapshotWaitpoints"; runId: string; rows: number }
  | { kind: "waitpoints"; completedByRunIds: (string | null)[] };

// A real store that records the reads that load child outputs and completed waitpoints.
class CountingPostgresRunStore extends PostgresRunStore {
  readonly reads: Read[] = [];

  override findRunsByIds(...args: any[]): any {
    const selection = args[1] as { select?: { output?: boolean } } | undefined;
    if (selection?.select?.output === true) {
      this.reads.push({ kind: "childOutputs", runIds: args[0] as string[] });
    }
    return super.findRunsByIds(...(args as [any, any, any]));
  }

  override async findManyWaitpoints(...args: any[]): Promise<any> {
    const rows = (await super.findManyWaitpoints(...(args as [any, any]))) as {
      completedByTaskRunId: string | null;
    }[];
    this.reads.push({
      kind: "waitpoints",
      completedByRunIds: rows.map((row) => row.completedByTaskRunId),
    });
    return rows;
  }

  override async findLatestExecutionSnapshot(
    ...args: Parameters<PostgresRunStore["findLatestExecutionSnapshot"]>
  ) {
    const snapshot = await super.findLatestExecutionSnapshot(...args);
    if (snapshot) {
      this.reads.push({
        kind: "snapshotWaitpoints",
        runId: snapshot.runId,
        rows: snapshot.completedWaitpoints.length,
      });
    }
    return snapshot;
  }

  override async findExecutionSnapshot(...args: any[]): Promise<any> {
    const snapshot = (await super.findExecutionSnapshot(...(args as [any, any, any]))) as {
      runId: string;
      completedWaitpoints?: unknown[];
    } | null;
    if (snapshot?.completedWaitpoints) {
      this.reads.push({
        kind: "snapshotWaitpoints",
        runId: snapshot.runId,
        rows: snapshot.completedWaitpoints.length,
      });
    }
    return snapshot;
  }
}

async function setup(prisma: PrismaClient, redisOptions: RedisOptions, c: Config) {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
  );
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const store = c.storeEnabled ? new WaitpointStoreCoordinator({ redisOptions }) : undefined;
  const delegate = new CountingPostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const isWaitpointStoreEnabled = () => c.storeEnabled;
  const runStore = new TaskRunExecutionSnapshotStore(delegate, {
    store: snapshotStore,
    mode: "redis-only",
    resolveDial: () => c.dial,
    residencyResolver: new SnapshotResidencyResolver({ store: snapshotStore }),
    resolveCompletedWaitpointsWithContext: createStoreRunCompletedWaitpointResolver(
      delegate,
      prisma,
      isWaitpointStoreEnabled
    ),
    logicalRunStoreRoute: "logical:1",
  });
  const engine = makeEngine(prisma, redisOptions, {
    store,
    snapshotStore,
    runStore,
    isWaitpointStoreEnabled: store ? isWaitpointStoreEnabled : undefined,
  });
  const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);
  return {
    engine,
    prisma,
    env,
    delegate,
    quit: async () => {
      await engine.quit();
      await store?.quit();
      await snapshotStore.quit();
    },
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;
type Parent = Awaited<ReturnType<typeof parentResumedFromBatch>>;

const expectedOutputs = Array.from({ length: CHILDREN }, (_, i) => itemPayload(i)).sort();

type Completed = { type: string; output?: string | null };
const runOutputs = (waitpoints: Completed[]) =>
  waitpoints
    .filter((w) => w.type === "RUN")
    .map((w) => w.output)
    .sort();

const headSnapshot = async (engine: RunEngine, runId: string) =>
  (await engine.getRunExecutionData({ runId }))!;

// The parent is EXECUTING and the continuation job its last completion scheduled has run, so no
// read of the parent's completed waitpoints is still to come.
async function resumeSettled(h: Harness, parentId: string) {
  await vi.waitFor(
    async () => {
      expect((await headSnapshot(h.engine, parentId)).snapshot.executionStatus).toBe("EXECUTING");
      expect(await h.engine["worker"].getJob(`continueRunIfUnblocked:${parentId}`)).toBeNull();
    },
    { timeout: 20_000, interval: 50 }
  );
}

// What `read` loaded of this parent's completed waitpoints and its children's outputs.
async function measure<T>(h: Harness, parent: Parent, read: () => Promise<T>) {
  await resumeSettled(h, parent.parent.id);
  const start = h.delegate.reads.length;
  const result = await read();
  const children = new Set(parent.children);
  const loaded = h.delegate.reads.slice(start);
  const reads: Reads = {
    childOutputReads: loaded.filter(
      (r) => r.kind === "childOutputs" && r.runIds.some((id) => children.has(id))
    ).length,
    waitpointRowsLoaded: loaded.reduce((rows, r) => {
      if (r.kind === "snapshotWaitpoints" && r.runId === parent.parent.id) return rows + r.rows;
      if (r.kind === "waitpoints")
        return rows + r.completedByRunIds.filter((id) => id !== null && children.has(id)).length;
      return rows;
    }, 0),
  };
  return { result, reads };
}

// A started parent blocked on a batch of CHILDREN runs, optionally checkpointed. Every child
// completes with its own payload as output, and the parent resumes with those outputs as completed
// waitpoints. The children use the Postgres-era run ids, whose outputs live on the run row.
async function parentResumedFromBatch(h: Harness, restored: boolean) {
  const { engine, prisma, env } = h;
  const batch = await setupBatchParent(h, CHILDREN);
  const children: string[] = [];
  for (let i = 0; i < CHILDREN; i++) {
    const child = await triggerItem(h, engine, batch, i, {
      friendlyId: `run_${generateRunOpsId()}`,
    });
    children.push(child.id);
  }
  await prisma.batchTaskRun.update({
    where: { id: batch.batchId },
    data: { successfulRunCount: CHILDREN },
  });
  let waiting = await headSnapshot(engine, batch.parent.id);
  expect(waiting.snapshot.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");
  if (restored) {
    const checkpoint = await engine.createCheckpoint({
      runId: batch.parent.id,
      snapshotId: waiting.snapshot.id,
      checkpoint: { type: "DOCKER", reason: "TEST_CHECKPOINT", location: "loc", imageRef: "img" },
    });
    expect(checkpoint.ok).toBe(true);
    waiting = await headSnapshot(engine, batch.parent.id);
  }

  let parentMessage: Awaited<ReturnType<RunEngine["dequeueFromWorkerQueue"]>>[number] | undefined;
  const resumed = restored ? "PENDING_EXECUTING" : "EXECUTING";
  await vi.waitFor(
    async () => {
      const dequeued = await engine.dequeueFromWorkerQueue({
        consumerId: "children",
        workerQueue: "main",
        blockingPopTimeoutSeconds: 0.2,
      });
      for (const m of dequeued) {
        if (m.run.id === batch.parent.id) {
          parentMessage = m;
          continue;
        }
        const attempt = await engine.startRunAttempt({
          runId: m.run.id,
          snapshotId: m.snapshot.id,
        });
        await engine.completeRunAttempt({
          runId: m.run.id,
          snapshotId: attempt.snapshot.id,
          completion: {
            id: m.run.id,
            ok: true,
            output: itemPayload(children.indexOf(m.run.id)),
            outputType: "application/json",
          },
        });
      }
      await engine.tryCompleteBatch({
        batchId: batch.batchId,
        organizationId: env.organization.id,
      });
      const status = (await headSnapshot(engine, batch.parent.id)).snapshot.executionStatus;
      expect(parentMessage !== undefined || status === resumed).toBe(true);
    },
    { timeout: 60_000, interval: 100 }
  );

  let pendingExecutingId: string | undefined;
  if (restored) {
    parentMessage ??= await vi.waitFor(
      async () => {
        const d = await engine.dequeueFromWorkerQueue({
          consumerId: "parent_restore",
          workerQueue: "main",
          blockingPopTimeoutSeconds: 1,
        });
        expect(d.map((m) => m.run.id)).toEqual([batch.parent.id]);
        return d[0]!;
      },
      { timeout: 10_000, interval: 100 }
    );
    pendingExecutingId = parentMessage.snapshot.id;
    await engine.continueRunExecution({ runId: batch.parent.id, snapshotId: pendingExecutingId });
  }
  await resumeSettled(h, batch.parent.id);
  const latest = await headSnapshot(engine, batch.parent.id);
  expect(runOutputs(latest.completedWaitpoints), "the head carries every child output").toEqual(
    expectedOutputs
  );
  return { parent: batch.parent, children, waiting, latest, pendingExecutingId };
}

describe("snapshot reads that do not need completed waitpoints leave child outputs alone", () => {
  const none: Reads = { childOutputReads: 0, waitpointRowsLoaded: 0 };
  // The runner's poll from PENDING_EXECUTING reads the resumed head's outputs exactly once. With
  // the waitpoint store off they are Postgres waitpoint rows instead of child run reads.
  const restoredPoll = (c: Config): Reads =>
    c.storeEnabled
      ? { childOutputReads: 1, waitpointRowsLoaded: 0 }
      : { childOutputReads: 0, waitpointRowsLoaded: CHILDREN };

  for (const c of configs) {
    containerTest(c.label, async ({ prisma, redisOptions }) => {
      const h = await setup(prisma, redisOptions, c);
      try {
        const warm = await parentResumedFromBatch(h, false);
        const latestId = warm.latest.snapshot.id;

        const heartbeat = await measure(h, warm, () =>
          h.engine.heartbeatRun({
            runId: warm.parent.id,
            snapshotId: latestId,
            environmentId: h.env.id,
          })
        );
        expect(heartbeat.result.snapshot.id).toBe(latestId);
        expect.soft(heartbeat.reads, "heartbeatRun").toEqual(none);

        const nothingNew = await measure(h, warm, () =>
          h.engine.getSnapshotsSince({
            runId: warm.parent.id,
            snapshotId: latestId,
            environmentId: h.env.id,
          })
        );
        expect(nothingNew.result).toEqual([]);
        expect.soft(nothingNew.reads, "getSnapshotsSince(latest)").toEqual(none);

        // The runner still gets every output where it needs them: the snapshots after the waiting
        // one, whose newest carries the completed waitpoints.
        const resume = await h.engine.getSnapshotsSince({
          runId: warm.parent.id,
          snapshotId: warm.waiting.snapshot.id,
          environmentId: h.env.id,
        });
        expect(resume!.at(-1)!.snapshot.id).toBe(latestId);
        expect(runOutputs(resume!.at(-1)!.completedWaitpoints)).toEqual(expectedOutputs);

        // A checkpointed parent restored from PENDING_EXECUTING, where the snapshot the runner
        // sends and the one it gets both carry a completed-waitpoint cycle.
        const restored = await parentResumedFromBatch(h, true);
        const afterRestore = await measure(h, restored, () =>
          h.engine.getSnapshotsSince({
            runId: restored.parent.id,
            snapshotId: restored.pendingExecutingId!,
            environmentId: h.env.id,
          })
        );
        expect(afterRestore.result!.at(-1)!.snapshot.id).toBe(restored.latest.snapshot.id);
        expect(runOutputs(afterRestore.result!.at(-1)!.completedWaitpoints)).toEqual(
          expectedOutputs
        );
        expect
          .soft(afterRestore.reads, "getSnapshotsSince(PENDING_EXECUTING)")
          .toEqual(restoredPoll(c));
      } finally {
        await h.quit();
      }
    });
  }
});
