// The outflow pass over the active run store, the archive stand-in and the waitpoint store's real
// read of a run's own waitpoint. The tests stand in for the ClickHouse feed: before a pass that should
// start the overlap, each deletes the run's pending change, as the feed does once it has the change.
import { createRedisClusterClient, type Cluster, type RedisOptions } from "@internal/redis";
import {
  ActiveRunRepairSweeper,
  ActiveRunStore,
  activeRunLifetimeKeys,
  OutflowArchiveWriter,
  OutflowStream,
  outflowMarkKey,
  outflowStreamKeyForRun,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
  runOutflowPass,
  runToPartition,
  snapshotKeys,
  type ActiveRunOutflowStore,
  type OutflowEntry,
  type OutflowPassAnswer,
} from "@internal/run-store";
import {
  hasLocalRedisServer,
  heteroRunOpsWithRedisTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { TaskRunStatus } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  activeRunChangeSequenceKey,
  activeRunParentSpanEntryKey,
  activeRunSpanEntryKey,
} from "../../../../run-store/src/activeRunStore/keys.js";
import { ACTIVE_RUN_FINAL_STATUSES } from "../../../../run-store/src/activeRunStore/scripts.js";
import {
  buildActiveRunCreateInput,
  generation3RunId,
} from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import {
  archiveStandInUpsert,
  createArchiveStandIn,
  readArchiveRow,
} from "../../../../run-store/src/testFixtures/archiveStandIn.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { StoreWaitpointCoordinator } from "../waitpointCoordinator/storeWaitpointCoordinator.js";

vi.setConfig({ testTimeout: 60_000 });

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
    }
  }
}

// The feed consumed the run's pending change.
async function consumedPendingChange(client: Cluster, runId: string) {
  await client.del(pendingChangeKey(runId));
  await client.zrem(pendingChangeIndexKeyForRun(runId), runId);
}

const failureOf = (status: TaskRunStatus) => ({
  status,
  completedAt: new Date(),
  error: { type: "INTERNAL_ERROR" as const, code: "TASK_RUN_CRASHED" as const, message: "crashed" },
  usageDurationMs: 2_000,
  costInCents: 1.5,
});

function doneOf(answer: OutflowPassAnswer) {
  if (answer.kind !== "done") throw new Error(`pass answered ${answer.kind}`);
  return answer;
}

describe.skipIf(!hasLocalRedisServer())("outflow pass over the active run store", () => {
  let cluster: LocalRedisCluster;
  let client: Cluster;

  // A cluster's start can outlast the default hook timeout on a loaded machine.
  beforeAll(async () => {
    ({ cluster, client } = await startActiveRunCluster());
  }, 60_000);

  afterAll(async () => {
    await client?.quit();
    await cluster?.stop();
  });

  async function setUp(uri17: string, redisOptions: RedisOptions) {
    await createArchiveStandIn(uri17);
    const writer = new OutflowArchiveWriter({
      connectionString: uri17,
      poolSize: 4,
      writeTimeoutMs: 10_000,
      reclaimIdleMs: 60_000,
      upsert: archiveStandInUpsert,
    });
    const store = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const stream = new OutflowStream(client);
    const waitpoints = new WaitpointStoreCoordinator({ redisOptions });
    const coordinator = new StoreWaitpointCoordinator({ store: waitpoints });
    let records: ActiveRunOutflowStore = store;
    const t = {
      store,
      coordinator,
      // The store the pass is given; a case may wrap it.
      wrap(wrapped: ActiveRunOutflowStore) {
        records = wrapped;
      },
      // A completed run created through the store, so it is listed, with entries of its own.
      async completedRun(): Promise<string> {
        const runId = generation3RunId();
        await store.createRun(
          buildActiveRunCreateInput(runId, {
            data: { spanId: `span_${runId}`, parentSpanId: `pspan_${runId}` },
          })
        );
        await store.failRunPermanently(runId, failureOf("COMPLETED_WITH_ERRORS"), {
          select: { id: true },
        });
        return runId;
      },
      async claim(runId: string): Promise<OutflowEntry> {
        const partition = runToPartition(runId);
        await stream.ensureGroup(partition);
        const { entries } = await stream.claim(partition, "test", 100);
        const entry = entries.find((e) => e.runId === runId);
        if (!entry) throw new Error(`no entry claimed for ${runId}`);
        return entry;
      },
      pass(copy: OutflowEntry[]) {
        return runOutflowPass(
          {
            stream,
            records,
            writer,
            readRunWaitpoint: (runId) => coordinator.readRunWaitpointState(runId),
          },
          { copy, overlapOnly: [] }
        );
      },
      async sequence(runId: string): Promise<bigint> {
        return BigInt((await client.get(activeRunChangeSequenceKey(runId)))!);
      },
      // The lifetime of each key of the run that exists.
      async lifetimes(runId: string): Promise<number[]> {
        const cycles = Number((await client.hget(snapshotKeys(runId).seq, "c")) ?? "0");
        const keys = activeRunLifetimeKeys(runId, cycles);
        // A run never blocked has no edges or connections key: only the keys it has are judged.
        return (await Promise.all(keys.map((key) => client.pttl(key)))).filter(
          (pttl) => pttl !== -2
        );
      },
      async entriesExist(runId: string): Promise<boolean> {
        const span = await client.get(activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`));
        const parentSpan = await client.sismember(
          activeRunParentSpanEntryKey(`pspan_${runId}`),
          runId
        );
        return span === runId && parentSpan === 1;
      },
      async close() {
        await writer.close();
        await waitpoints.quit();
      },
    };
    return t;
  }

  const lifetimeOf = (pttls: number[]) => pttls.map((pttl) => (pttl > 0 ? "set" : pttl));

  // Catches: a move before the run's waitpoint completes, or an overlap over an uncopied change.
  heteroRunOpsWithRedisTest(
    "a run waits for its own waitpoint, then moves; a change before the overlap is copied again",
    async ({ uri17, prisma17, redisOptions }) => {
      const t = await setUp(uri17, redisOptions);
      try {
        // (a) Its run waitpoint pending: copied and confirmed, then held with no lifetime.
        const held = await t.completedRun();
        const data = t.coordinator.mintAssociatedWaitpointData({
          projectId: `proj_${held}`,
          environmentId: `env_${held}`,
          anchorRunId: held,
        });
        await t.coordinator.createAssociatedWaitpoint({ runId: held, data });
        const heldEntry = await t.claim(held);
        await consumedPendingChange(client, held);
        const sequence = await t.sequence(held);
        const waiting = doneOf(await t.pass([heldEntry]));
        expect(waiting.outcomes).toEqual([{ entry: heldEntry, outcome: { kind: "waiting" } }]);
        expect((await readArchiveRow(prisma17, held))?.changeSequence).toBe(sequence);
        expect(await client.get(outflowMarkKey(held))).toBe(heldEntry.entryId);
        const streamKey = outflowStreamKeyForRun(held);
        expect(await client.xrange(streamKey, heldEntry.entryId, heldEntry.entryId)).toHaveLength(
          1
        );
        expect(await t.entriesExist(held)).toBe(true);
        expect(new Set(await t.lifetimes(held))).toEqual(new Set([-1]));

        await t.coordinator.complete({
          waitpointId: data.id,
          output: { value: "{}", isError: false },
        });
        const moved = doneOf(await t.pass([heldEntry]));
        expect(moved.outcomes).toEqual([{ entry: heldEntry, outcome: { kind: "moved" } }]);
        const archived = await readArchiveRow(prisma17, held);
        expect(archived?.run).toEqual(await t.store.findRunOnPrimary({ id: held }));
        expect(archived?.changeSequence).toBe(sequence);
        expect(new Set(lifetimeOf(await t.lifetimes(held)))).toEqual(new Set(["set"]));
        expect(await t.entriesExist(held)).toBe(false);

        // (b) No run waitpoint: moved by the first pass.
        const plain = await t.completedRun();
        const plainEntry = await t.claim(plain);
        await consumedPendingChange(client, plain);
        expect(doneOf(await t.pass([plainEntry])).outcomes).toEqual([
          { entry: plainEntry, outcome: { kind: "moved" } },
        ]);
        expect(new Set(lifetimeOf(await t.lifetimes(plain)))).toEqual(new Set(["set"]));

        // (c) A tag written just before the first overlap: copied again, then moved at the new
        // sequence, which the archive holds when the overlap is asked for.
        const tagged = await t.completedRun();
        const taggedEntry = await t.claim(tagged);
        await consumedPendingChange(client, tagged);
        const before = await t.sequence(tagged);
        const archivedAtOverlap: Array<{ tags: string[]; sequence: bigint } | undefined> = [];
        t.wrap({
          readRunsForOutflow: (runIds) => t.store.readRunsForOutflow(runIds),
          removeEntries: (runId) => t.store.removeEntries(runId),
          startOverlap: async (request) => {
            if (archivedAtOverlap.length === 0) {
              await t.store.pushTags(tagged, ["late"], { runtimeEnvironmentId: `env_${tagged}` });
            }
            const row = await readArchiveRow(prisma17, tagged);
            archivedAtOverlap.push(row && { tags: row.run.runTags, sequence: row.changeSequence });
            return t.store.startOverlap(request);
          },
        });
        const first = doneOf(await t.pass([taggedEntry]));
        expect(first.outcomes).toEqual([{ entry: taggedEntry, outcome: { kind: "copyAgain" } }]);
        expect(new Set(await t.lifetimes(tagged))).toEqual(new Set([-1]));
        await consumedPendingChange(client, tagged);
        const second = doneOf(await t.pass(first.next.copy));
        expect(second.outcomes.map(({ outcome }) => outcome.kind)).toEqual(["moved"]);
        expect(archivedAtOverlap).toEqual([
          { tags: ["tag-a", "tag-b"], sequence: before },
          { tags: ["tag-a", "tag-b", "late"], sequence: before + 1n },
        ]);
        expect(new Set(lifetimeOf(await t.lifetimes(tagged)))).toEqual(new Set(["set"]));
      } finally {
        await t.close();
      }
    }
  );

  // Catches: the entries of a run its create or the repair reader may still write removed before
  // they are written, then left with no lifetime once the overlap starts.
  heteroRunOpsWithRedisTest(
    "a run whose entries are not settled keeps them and is copied again",
    async ({ uri17, prisma17, redisOptions }) => {
      const t = await setUp(uri17, redisOptions);
      const asked: string[] = [];
      t.wrap({
        readRunsForOutflow: (runIds) => {
          asked.push("read");
          return t.store.readRunsForOutflow(runIds);
        },
        removeEntries: (runId) => {
          asked.push("removeEntries");
          return t.store.removeEntries(runId);
        },
        startOverlap: (request) => {
          asked.push("startOverlap");
          return t.store.startOverlap(request);
        },
      });
      try {
        // SADD on a string answers WRONGTYPE: the create writes the span entry and leaves the parent
        // span entry to the repair reader.
        const runId = generation3RunId();
        const parentSpanKey = activeRunParentSpanEntryKey(`pspan_${runId}`);
        const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
        await client.set(parentSpanKey, "planted");
        await t.store.createRun(
          buildActiveRunCreateInput(runId, {
            data: { spanId: `span_${runId}`, parentSpanId: `pspan_${runId}` },
          })
        );
        await client.del(parentSpanKey);
        await t.store.failRunPermanently(runId, failureOf("COMPLETED_WITH_ERRORS"), {
          select: { id: true },
        });
        const entry = await t.claim(runId);
        await consumedPendingChange(client, runId);

        const first = doneOf(await t.pass([entry]));
        expect(first.outcomes).toEqual([{ entry, outcome: { kind: "copyAgain" } }]);
        expect(first.next).toEqual({ copy: [entry], overlapOnly: [] });
        expect(asked).toEqual(["read", "removeEntries"]);
        expect(await client.get(spanKey)).toBe(runId);
        expect(new Set(await t.lifetimes(runId))).toEqual(new Set([-1]));
        expect(await client.get(outflowMarkKey(runId))).toBe(entry.entryId);

        const sweeper = new ActiveRunRepairSweeper({
          client,
          owner: `outflow_${runId}`,
          leaseTtlMs: 30_000,
          minIdleMs: 0,
        });
        try {
          const tick = await sweeper.tick();
          expect(tick.outcomes.filter((o) => o.runId === runId)).toEqual([
            { kind: "repaired", runId },
          ]);
        } finally {
          await sweeper.stop();
        }
        expect(await t.entriesExist(runId)).toBe(true);

        const second = doneOf(await t.pass(first.next.copy));
        expect(second.outcomes).toEqual([{ entry, outcome: { kind: "moved" } }]);
        expect(await client.get(spanKey)).toBeNull();
        expect(await client.sismember(activeRunParentSpanEntryKey(`pspan_${runId}`), runId)).toBe(
          0
        );
        expect(new Set(lifetimeOf(await t.lifetimes(runId)))).toEqual(new Set(["set"]));
        expect((await readArchiveRow(prisma17, runId))?.changeSequence).toBe(
          await t.sequence(runId)
        );
      } finally {
        await t.close();
      }
    }
  );

  // Catches: a run of any status that is not final copied, losing its entries or given a lifetime.
  heteroRunOpsWithRedisTest(
    "a run that is no longer final is refused and keeps its keys",
    async ({ uri17, prisma17, redisOptions }) => {
      const t = await setUp(uri17, redisOptions);
      // Every status of the enum the store does not treat as final.
      const notFinal = Object.values(TaskRunStatus).filter(
        (status) => !ACTIVE_RUN_FINAL_STATUSES.includes(status)
      );
      expect(notFinal).toContain("EXECUTING");
      const refusal = { kind: "refused", reason: "the run is not final" };
      const outcomesOf = (answer: OutflowPassAnswer) =>
        doneOf(answer).outcomes.map(({ entry, outcome }) => [entry.runId, outcome]);
      try {
        // (a) Claimed, then made not final through the store, which unlists it.
        const reopened: OutflowEntry[] = [];
        // The store's operations the pass asks for, each passed on to the store.
        const asked: string[] = [];
        t.wrap({
          readRunsForOutflow: (runIds) => {
            asked.push("read");
            return t.store.readRunsForOutflow(runIds);
          },
          removeEntries: (runId) => {
            asked.push("removeEntries");
            return t.store.removeEntries(runId);
          },
          startOverlap: (request) => {
            asked.push("startOverlap");
            return t.store.startOverlap(request);
          },
        });
        for (const status of notFinal) {
          const runId = await t.completedRun();
          const entry = await t.claim(runId);
          reopened.push(entry);
          await t.store.failRunPermanently(runId, failureOf(status), { select: { id: true } });
          await consumedPendingChange(client, runId);
          // The write that left it not final removed its mark and its stream entry.
          expect(await client.exists(outflowMarkKey(runId)), status).toBe(0);
          expect(
            await client.xrange(outflowStreamKeyForRun(runId), entry.entryId, entry.entryId),
            status
          ).toEqual([]);
        }
        const refused = doneOf(await t.pass(reopened));
        expect(outcomesOf(refused)).toEqual(reopened.map((entry) => [entry.runId, refusal]));
        expect(refused.next).toEqual({ copy: [], overlapOnly: [] });
        expect(refused.archived).toBe(false);
        expect(asked).toEqual(["read"]);
        for (const { runId } of reopened) {
          expect(await readArchiveRow(prisma17, runId), runId).toBeUndefined();
          expect(await t.entriesExist(runId), runId).toBe(true);
          expect(new Set(await t.lifetimes(runId)), runId).toEqual(new Set([-1]));
          expect(await client.exists(outflowMarkKey(runId)), runId).toBe(0);
        }

        // (b) Made not final just before the overlap: copied again, then refused.
        const late = new Map<string, TaskRunStatus>();
        const lateEntries: OutflowEntry[] = [];
        for (const status of notFinal) {
          const runId = await t.completedRun();
          lateEntries.push(await t.claim(runId));
          await consumedPendingChange(client, runId);
          late.set(runId, status);
        }
        t.wrap({
          readRunsForOutflow: (runIds) => t.store.readRunsForOutflow(runIds),
          removeEntries: (runId) => t.store.removeEntries(runId),
          startOverlap: async (request) => {
            const status = late.get(request.runId);
            if (status) {
              late.delete(request.runId);
              await t.store.failRunPermanently(request.runId, failureOf(status), {
                select: { id: true },
              });
            }
            return t.store.startOverlap(request);
          },
        });
        const first = doneOf(await t.pass(lateEntries));
        expect(outcomesOf(first)).toEqual(
          lateEntries.map((entry) => [entry.runId, { kind: "copyAgain" }])
        );
        for (const { runId } of lateEntries) await consumedPendingChange(client, runId);
        // The next set is in the order the overlaps answered: compared by run.
        expect(Object.fromEntries(outcomesOf(await t.pass(first.next.copy)))).toEqual(
          Object.fromEntries(lateEntries.map((entry) => [entry.runId, refusal]))
        );
        for (const { runId } of lateEntries) {
          expect(new Set(await t.lifetimes(runId)), runId).toEqual(new Set([-1]));
        }
      } finally {
        await t.close();
      }
    }
  );
});
