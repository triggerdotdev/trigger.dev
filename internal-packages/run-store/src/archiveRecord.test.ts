import { RunArchivePrismaClient } from "@internal/run-archive-database";
import type { RunOpsPrismaClient } from "@internal/run-ops-database";
import { runArchiveWithRunOpsAndRedisTest } from "@internal/testcontainers";
import { type TaskRun, TaskRunStatus } from "@trigger.dev/database";
import { Client } from "pg";
import { describe, expect } from "vitest";
import { ACTIVE_RUN_FINAL_STATUSES } from "./activeRunStore/scripts.js";
import { ArchiveRunStore } from "./archiveRunStore.js";
import { createArchiveSetUpsert } from "./archiveSetUpsert.js";
import { type ArchiveRow, type ArchiveUpsertInput, toArchiveRow } from "./outflowArchive.js";
import { PostgresRunStore } from "./PostgresRunStore.js";

const DAY_MS = 86_400_000;
const RETENTION_30D = 2_592_000_000;
const upsert30 = createArchiveSetUpsert({ retentionMs: RETENTION_30D });
const upsert36h = createArchiveSetUpsert({ retentionMs: 129_600_000 });

const ORG = "org_rec";
const PROJECT = "proj_rec";
const ENV = "env_rec";
const PARENT = "run_rec_parent";
const ROOT = "run_rec_root";
const ATTEMPT = "attempt_rec_parent";
const BATCH = "batch_rec";
const FINAL_STATUSES = [
  "CANCELED",
  "INTERRUPTED",
  "COMPLETED_SUCCESSFULLY",
  "COMPLETED_WITH_ERRORS",
  "SYSTEM_FAILURE",
  "CRASHED",
  "EXPIRED",
  "TIMED_OUT",
];
// Every other status. The two lists together are the whole enum, so a status added to it must be
// placed in one of them.
const NON_FINAL_STATUSES = [
  "DELAYED",
  "PENDING",
  "PENDING_VERSION",
  "WAITING_FOR_DEPLOY",
  "DEQUEUED",
  "EXECUTING",
  "WAITING_TO_RESUME",
  "RETRYING_AFTER_FAILURE",
  "PAUSED",
];
// The source set: one run per final status and a born-terminal SYSTEM_FAILURE run.
const SOURCE = [
  "run_rec_a",
  "run_rec_b",
  "run_rec_c",
  "run_rec_d",
  "run_rec_e",
  "run_rec_f",
  "run_rec_g",
  "run_rec_h",
  "run_rec_i",
];
// Run d carries every optional field; run g has no completion time; run i is born terminal.
const FULL = "run_rec_d";
const NO_COMPLETION = "run_rec_g";
const BORN_TERMINAL = "run_rec_i";
const T0 = Date.parse("2024-05-01T08:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

/** Writes the source set to the run-ops `TaskRun`, out of id order, with the rows its keys need. */
async function seedSourceRuns(prisma17: RunOpsPrismaClient) {
  const common = {
    engine: "V2",
    runtimeEnvironmentId: ENV,
    projectId: PROJECT,
    payload: '{"in":1}',
    payloadType: "application/json",
    traceId: "trace_rec",
    taskIdentifier: "rec-task",
    queue: "task/rec-task",
    taskEventStore: "taskEvent",
    depth: 1,
  } as const;
  await prisma17.batchTaskRun.create({
    data: { id: BATCH, friendlyId: "batch_rec", runtimeEnvironmentId: ENV },
  });
  for (const [id, minute] of [
    [ROOT, -30],
    [PARENT, -20],
  ] as const) {
    await prisma17.taskRun.create({
      data: {
        ...common,
        id,
        friendlyId: `friendly_${id}`,
        status: "COMPLETED_SUCCESSFULLY",
        spanId: `span_${id}`,
        createdAt: at(minute),
        completedAt: at(minute + 1),
        depth: id === ROOT ? 0 : 1,
        rootTaskRunId: id === ROOT ? null : ROOT,
      },
    });
  }
  await prisma17.taskRunAttempt.create({
    data: {
      id: ATTEMPT,
      friendlyId: "attempt_rec",
      taskRunId: PARENT,
      backgroundWorkerId: "worker_rec",
      backgroundWorkerTaskId: "worker_task_rec",
      runtimeEnvironmentId: ENV,
      queueId: "queue_rec",
    },
  });

  // Each run: its status, creation minute and the fields it sets beyond `common`.
  const runs: Record<string, { status: string; minute: number; data: Record<string, unknown> }> = {
    run_rec_a: {
      status: "CANCELED",
      minute: 7,
      data: {
        runTags: ["tag_a"],
        error: { type: "STRING_ERROR", raw: "canceled" },
        attemptNumber: 1,
        isWarmStart: true,
      },
    },
    run_rec_b: {
      status: "INTERRUPTED",
      minute: 3,
      data: { attemptNumber: 1, statusReason: "interrupted" },
    },
    run_rec_c: {
      status: "COMPLETED_SUCCESSFULLY",
      minute: 5,
      data: {
        payload: "packets/proj_rec/run_rec_c/payload.json",
        payloadType: "application/store",
        scheduleId: "sched_rec",
        scheduleInstanceId: "sched_inst_rec",
        output: '{"out":"c"}',
        attemptNumber: 1,
        runTags: [],
      },
    },
    [FULL]: {
      status: "COMPLETED_WITH_ERRORS",
      minute: 1,
      data: {
        statusReason: "failed after retries",
        idempotencyKey: "idem_rec_d",
        idempotencyKeyExpiresAt: at(24 * 60),
        idempotencyKeyOptions: { key: "user-key", scope: "global" },
        debounce: { key: "debounce_rec", delay: "5s", createdAt: at(0).toISOString() },
        isTest: true,
        context: { org: { slug: "rec" } },
        traceContext: { traceparent: "00-trace_rec-span_rec-01" },
        environmentType: "PRODUCTION",
        organizationId: ORG,
        lockedQueueId: "queue_rec",
        workerQueue: "worker-queue-rec",
        region: "region-rec",
        secondaryMasterQueue: "secondary-rec",
        attemptNumber: 3,
        runTags: ["tag_d1", "tag_d2"],
        taskVersion: "20240501.1",
        sdkVersion: "4.0.0",
        cliVersion: "4.0.0",
        startedAt: at(1.5),
        executedAt: at(1.6),
        machinePreset: "small-1x",
        usageDurationMs: 4321,
        costInCents: 0.1 + 0.2,
        baseCostInCents: 0.5,
        lockedAt: at(1.4),
        lockedById: "worker_task_rec",
        lockedToVersionId: "worker_rec",
        priorityMs: 100,
        concurrencyKey: "ck_rec",
        gates: [{ queue: "gate-queue" }],
        delayUntil: at(1.2),
        queuedAt: at(1.3),
        ttl: "10m",
        maxAttempts: 3,
        lockedRetryConfig: { maxAttempts: 3, factor: 2 },
        oneTimeUseToken: "otu_rec_d",
        queueTimestamp: at(1.3),
        scheduleInstanceId: "sched_inst_rec_d",
        scheduleId: "sched_rec_d",
        bulkActionGroupIds: ["bulk_rec_1", "bulk_rec_2"],
        logsDeletedAt: at(60),
        replayedFromTaskRunFriendlyId: "run_replayed_rec",
        rootTaskRunId: ROOT,
        parentTaskRunId: PARENT,
        parentTaskRunAttemptId: ATTEMPT,
        batchId: BATCH,
        resumeParentOnCompletion: true,
        depth: 2,
        parentSpanId: `span_${PARENT}`,
        runChainState: { concurrency: { queues: [] } },
        seedMetadata: '{"seed":1}',
        seedMetadataType: "application/json",
        metadata: '{"meta":1}',
        metadataType: "application/json",
        metadataVersion: 3,
        annotations: { triggerSource: "api", triggerAction: "trigger" },
        isWarmStart: false,
        output: '{"partial":true}',
        outputType: "application/json",
        error: { type: "BUILT_IN_ERROR", name: "Error", message: "boom" },
        planType: "pro",
        maxDurationInSeconds: 300,
        realtimeStreamsVersion: "v2",
        realtimeStreams: ["default", "logs"],
        streamBasinName: "basin-rec",
      },
    },
    run_rec_e: {
      status: "SYSTEM_FAILURE",
      minute: 9,
      data: { attemptNumber: 2, error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED" } },
    },
    run_rec_f: {
      status: "CRASHED",
      minute: 4,
      data: { attemptNumber: 1, bulkActionGroupIds: [] },
    },
    [NO_COMPLETION]: {
      status: "EXPIRED",
      minute: 8,
      data: { ttl: "1m", expiredAt: at(9), realtimeStreams: [] },
    },
    run_rec_h: {
      status: "TIMED_OUT",
      minute: 6,
      data: { attemptNumber: 1, maxDurationInSeconds: 30 },
    },
    [BORN_TERMINAL]: { status: "SYSTEM_FAILURE", minute: 2, data: {} },
  };
  // Out of id order.
  for (const id of [
    NO_COMPLETION,
    FULL,
    BORN_TERMINAL,
    "run_rec_a",
    "run_rec_h",
    "run_rec_c",
    "run_rec_f",
    "run_rec_b",
    "run_rec_e",
  ]) {
    const { status, minute, data } = runs[id]!;
    await prisma17.taskRun.create({
      data: {
        ...common,
        id,
        friendlyId: `friendly_${id}`,
        spanId: `span_${id}`,
        status,
        createdAt: at(minute),
        completedAt: id === NO_COMPLETION ? null : at(minute + 0.5),
        ...data,
      } as never,
    });
  }
}

const sourceStore = (prisma17: RunOpsPrismaClient) =>
  new PostgresRunStore({
    prisma: prisma17 as never,
    readOnlyPrisma: prisma17 as never,
    schemaVariant: "dedicated",
  });

/** Seeds the source set and reads each run back by id through the run-ops store. */
async function readSource(prisma17: RunOpsPrismaClient): Promise<Map<string, TaskRun>> {
  await seedSourceRuns(prisma17);
  const store = sourceStore(prisma17);
  const runs = new Map<string, TaskRun>();
  for (const id of SOURCE) {
    const run = await store.findRun({ id });
    expect(run, id).not.toBeNull();
    runs.set(id, run as TaskRun);
  }
  return runs;
}

async function withArchive<T>(
  archiveUri: string,
  fn: (archive: { client: Client; store: ArchiveRunStore }) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString: archiveUri });
  const prisma = new RunArchivePrismaClient({ datasources: { db: { url: archiveUri } } });
  await client.connect();
  try {
    return await fn({
      client,
      store: new ArchiveRunStore({ writer: prisma as never, replica: prisma as never }),
    });
  } finally {
    await client.end();
    await prisma.$disconnect();
  }
}

/** One upsert call in its own read-committed transaction, committed. */
async function call(client: Client, inputs: ArchiveUpsertInput[], upsert = upsert30) {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    const answers = await upsert(client, inputs);
    await client.query("COMMIT");
    return answers;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

const input = (row: ArchiveRow, changeSequence: bigint | number): ArchiveUpsertInput => ({
  row,
  changeSequence: BigInt(changeSequence),
});
const held = (changeSequence: bigint | number) => ({
  kind: "held",
  changeSequence: BigInt(changeSequence),
});

async function partitionOf(client: Client, id: string) {
  const { rows } = await client.query<{ partition: string }>(
    `SELECT tableoid::regclass::text AS partition FROM "public"."TaskRunArchive" WHERE "id" = $1`,
    [id]
  );
  expect(rows, id).toHaveLength(1);
  return rows[0]!.partition;
}

describe("archived run record", () => {
  // Catches: a field lost, renamed or changed between the source row and the archived run read
  // back through the archive store, or an extra field beside deleteAt and changeSequence.
  runArchiveWithRunOpsAndRedisTest(
    "an archived run reads back equal to its source row",
    async ({ prisma17, archiveUri }) => {
      const source = await readSource(prisma17);
      await withArchive(archiveUri, async ({ client, store }) => {
        const order = [...SOURCE].reverse();
        order.push(order.splice(3, 1)[0]!);
        expect(order).not.toEqual([...order].sort());
        const answers = await call(
          client,
          order.map((id) => input(toArchiveRow(source.get(id)!), 1))
        );
        expect(answers).toEqual(new Map(SOURCE.map((id) => [id, held(1)])));

        for (const id of SOURCE) {
          const sourceRun = source.get(id)!;
          const archived = (await store.findRun({ id })) as Record<string, unknown> | null;
          expect(archived, id).not.toBeNull();
          expect(Object.keys(archived!).sort(), id).toEqual(
            [...Object.keys(sourceRun), "changeSequence", "deleteAt"].sort()
          );
          const { deleteAt, changeSequence, ...fields } = archived!;
          expect(fields, id).toEqual(sourceRun);
          const from = sourceRun.completedAt ?? sourceRun.createdAt;
          expect(deleteAt, id).toEqual(new Date(from.getTime() + RETENTION_30D));
          expect(changeSequence, id).toBe(1n);
        }
        expect(source.get(NO_COMPLETION)!.completedAt).toBeNull();
      });
    }
  );

  // Catches: a source set that no longer covers a final status, the born-terminal case, or an
  // optional column (one added to the run table later and left unset included), a status
  // added to the enum but to neither list, and a final list that differs from the statuses the
  // outflow treats as final.
  runArchiveWithRunOpsAndRedisTest(
    "the source set covers every final status and every optional column",
    async ({ prisma17, uri17 }) => {
      expect([...FINAL_STATUSES].sort()).toEqual([...ACTIVE_RUN_FINAL_STATUSES].sort());
      expect([...FINAL_STATUSES, ...NON_FINAL_STATUSES].sort()).toEqual(
        Object.values(TaskRunStatus).sort()
      );
      const source = [...(await readSource(prisma17)).values()] as unknown as Record<
        string,
        unknown
      >[];
      expect(source.map((run) => run.status).sort()).toEqual(
        [...FINAL_STATUSES, "SYSTEM_FAILURE"].sort()
      );

      const pg = new Client({ connectionString: uri17 });
      await pg.connect();
      let columns: { column_name: string; is_nullable: string; data_type: string }[];
      try {
        ({ rows: columns } = await pg.query(
          `SELECT column_name, is_nullable, data_type FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'TaskRun'`
        ));
      } finally {
        await pg.end();
      }
      const field = (column: string) => (column === "masterQueue" ? "workerQueue" : column);
      expect(columns.map((c) => field(c.column_name)).sort()).toEqual(
        Object.keys(source[0]!).sort()
      );

      const bornTerminal = source.find((run) => run.id === BORN_TERMINAL)!;
      expect(bornTerminal.status).toBe("SYSTEM_FAILURE");
      expect(bornTerminal.attemptNumber).toBeNull();
      const lockColumns = columns.filter((c) => c.column_name.startsWith("locked"));
      expect(lockColumns.length).toBeGreaterThan(0);
      for (const { column_name } of lockColumns) {
        expect(bornTerminal[column_name], column_name).toBeNull();
      }

      for (const { column_name, is_nullable, data_type } of columns) {
        const values = source.map((run) => run[field(column_name)]);
        if (data_type === "ARRAY") {
          expect(
            values.some((v) => Array.isArray(v) && v.length > 0),
            `${column_name} non-empty`
          ).toBe(true);
          expect(
            values.some((v) => Array.isArray(v) && v.length === 0),
            `${column_name} empty`
          ).toBe(true);
        } else if (is_nullable === "YES") {
          expect(
            values.some((v) => v !== null),
            `${column_name} set`
          ).toBe(true);
          expect(
            values.some((v) => v === null),
            `${column_name} null`
          ).toBe(true);
        }
      }
      expect(source.filter((run) => run.payloadType === "application/store")).toHaveLength(1);
    }
  );

  // Catches: a late copy undoing a tag or an idempotency-key clear made in the archive, or a
  // change or later copy (with another retention) moving deleteAt or the partition.
  runArchiveWithRunOpsAndRedisTest(
    "changes made in the archive survive late copies and keep deleteAt",
    async ({ prisma17, archiveUri }) => {
      const source = await readSource(prisma17);
      const R = "run_rec_c";
      const S = FULL;
      await withArchive(archiveUri, async ({ client, store }) => {
        const rowR = toArchiveRow(source.get(R)!);
        const rowS = toArchiveRow(source.get(S)!);
        expect(await call(client, [input(rowR, 7), input(rowS, 7)])).toEqual(
          new Map([
            [R, held(7)],
            [S, held(7)],
          ])
        );

        // (a) a tag added in the archive survives late copies at the held sequence and lower.
        const beforeR = await store.findRun({ id: R });
        const partitionR = await partitionOf(client, R);
        await store.pushTags(R, ["late"], { runtimeEnvironmentId: rowR.runtimeEnvironmentId });
        expect(await call(client, [input(rowR, 7)])).toEqual(new Map([[R, held(7)]]));
        expect(await call(client, [input(rowR, 6)])).toEqual(new Map([[R, held(7)]]));
        const afterR = await store.findRun({ id: R });
        expect(afterR!.runTags).toContain("late");
        expect((afterR as Record<string, unknown>).deleteAt).toEqual(
          (beforeR as Record<string, unknown>).deleteAt
        );
        expect(await partitionOf(client, R)).toBe(partitionR);

        // (b) an idempotency-key clear in the archive leaves deleteAt and survives late copies.
        const beforeS = (await store.findRun({ id: S })) as Record<string, unknown>;
        const partitionS = await partitionOf(client, S);
        expect(rowS.idempotencyKey).not.toBeNull();
        expect(rowS.idempotencyKeyExpiresAt).not.toBeNull();
        expect(
          await store.clearIdempotencyKey({
            byId: { runId: S, idempotencyKey: rowS.idempotencyKey! },
          })
        ).toEqual({ count: 1 });
        const expectCleared = async () => {
          const row = (await store.findRun({ id: S })) as Record<string, unknown>;
          expect(row.idempotencyKey).toBeNull();
          expect(row.idempotencyKeyExpiresAt).toBeNull();
          expect(row.deleteAt).toEqual(beforeS.deleteAt);
          expect(await partitionOf(client, S)).toBe(partitionS);
        };
        await expectCleared();
        expect(await call(client, [input(rowS, 7)])).toEqual(new Map([[S, held(7)]]));
        expect(await call(client, [input(rowS, 6)])).toEqual(new Map([[S, held(7)]]));
        await expectCleared();

        // (c) a later copy with another retention and the key cleared keeps deleteAt.
        const cleared = { ...rowS, idempotencyKey: null, idempotencyKeyExpiresAt: null };
        expect(await call(client, [input(cleared, 8)], upsert36h)).toEqual(new Map([[S, held(8)]]));
        await expectCleared();
        expect(((await store.findRun({ id: S })) as Record<string, unknown>).changeSequence).toBe(
          8n
        );
      });
    }
  );

  // Catches: an upsert answer that is not the sequence a read on the primary returns, a refused
  // run stored, or findRunOnPrimary reading the replica.
  runArchiveWithRunOpsAndRedisTest(
    "each sequence a set of 500 answers is the one read on the primary",
    async ({ prisma17, archiveUri }) => {
      const base = toArchiveRow((await readSource(prisma17)).get(FULL)!);
      const firstDay = Date.parse("2031-06-01T06:00:00.000Z");
      const rowOf = (i: number): ArchiveRow => {
        const id = `run_set_${String(i).padStart(4, "0")}`;
        const completedAt = new Date(firstDay + (i % 10) * DAY_MS + i * 1000);
        return {
          ...base,
          id,
          friendlyId: `friendly_${id}`,
          spanId: `span_${id}`,
          idempotencyKey: null,
          idempotencyKeyExpiresAt: null,
          oneTimeUseToken: null,
          createdAt: new Date(completedAt.getTime() - 60_000),
          completedAt,
        };
      };
      const rows = Array.from({ length: 499 }, (_, i) => rowOf(i));
      const higher = new Set(rows.filter((_, i) => i % 5 === 2).map((row) => row.id));
      expect(higher.size).toBe(100);
      const planted = {
        ...rowOf(499),
        status: "NOT_A_STATUS",
      } as unknown as ArchiveRow;
      const set = [...rows.map((row) => input(row, 10)), input(planted, 10)];
      // Out of run id order: a fixed shuffle.
      for (let i = set.length - 1, seed = 11; i > 0; i--) {
        seed = (seed * 48271) % 2147483647;
        const j = seed % (i + 1);
        [set[i], set[j]] = [set[j]!, set[i]!];
      }
      expect(set.map((s) => s.row.id)).not.toEqual(set.map((s) => s.row.id).sort());

      const writer = new RunArchivePrismaClient({ datasources: { db: { url: archiveUri } } });
      const closedReplica = new RunArchivePrismaClient({
        datasources: { db: { url: "postgresql://postgres:postgres@127.0.0.1:1/archive" } },
      });
      try {
        await withArchive(archiveUri, async ({ client }) => {
          await call(
            client,
            rows.filter((row) => higher.has(row.id)).map((row) => input(row, 50))
          );
          const answers = await call(client, set);
          expect(answers.size).toBe(500);
          const heldAnswers = [...answers.values()].filter((a) => a.kind === "held");
          expect(heldAnswers).toHaveLength(499);
          expect(answers.get(planted.id)).toEqual({
            kind: "refused",
            reason: expect.stringMatching(/^22P02: \S/),
          });

          const store = new ArchiveRunStore({
            writer: writer as never,
            replica: closedReplica as never,
          });
          for (const row of rows) {
            const answer = answers.get(row.id);
            expect(answer, row.id).toEqual(held(higher.has(row.id) ? 50 : 10));
            const read = (await store.findRunOnPrimary({ id: row.id })) as Record<
              string,
              unknown
            > | null;
            expect(read?.changeSequence, row.id).toBe(
              answer!.kind === "held" ? answer!.changeSequence : undefined
            );
          }
          expect(await store.findRunOnPrimary({ id: planted.id })).toBeNull();
        });
      } finally {
        await writer.$disconnect();
        await closedReplica.$disconnect();
      }
    }
  );
});
