import { type RedisOptions } from "@internal/redis";
import { LogicalReplicationClient, type PgoutputMessage } from "@internal/replication";
import { RunArchivePrismaClient } from "@internal/run-archive-database";
import { runArchiveWithRunOpsAndRedisTest } from "@internal/testcontainers";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { setTimeout } from "timers/promises";
import { describe, expect } from "vitest";
import { ArchiveRunStore } from "./archiveRunStore.js";
import { createArchiveSetUpsert } from "./archiveSetUpsert.js";
import type { ArchiveRow, ArchiveUpsertInput } from "./outflowArchive.js";

const DAY_MS = 86_400_000;
const RETENTION_30D = 2_592_000_000;
const upsert30 = createArchiveSetUpsert({ retentionMs: RETENTION_30D });

/** A run row with every column set to a valid value. */
function archiveRow(overrides: Partial<ArchiveRow> & { id: string }): ArchiveRow {
  const at = new Date("2031-03-15T12:00:00.000Z");
  return {
    number: 7,
    friendlyId: `run_${overrides.id}`,
    engine: "V2",
    status: "COMPLETED_WITH_ERRORS",
    statusReason: "reason",
    idempotencyKey: "idem",
    idempotencyKeyExpiresAt: at,
    idempotencyKeyOptions: ["payload", { nested: true }],
    debounce: { key: "debounce", delay: { ms: 5 } },
    taskIdentifier: "archive-task",
    isTest: true,
    payload: '{"in":1}',
    payloadType: "application/json",
    context: { a: { b: [1, 2, { c: "d" }] } },
    traceContext: { traceparent: { id: "00-abc" } },
    traceId: "trace_1",
    spanId: "span_1",
    runtimeEnvironmentId: "env_1",
    environmentType: "PRODUCTION",
    projectId: "project_1",
    organizationId: "org_1",
    queue: "task/archive-task",
    lockedQueueId: "queue_1",
    masterQueue: "worker-queue",
    region: "region-1",
    secondaryMasterQueue: "secondary",
    attemptNumber: 3,
    createdAt: new Date(at.getTime() - 2 * DAY_MS),
    updatedAt: at,
    runTags: ['a,b "quoted" é', "plain"],
    taskVersion: "20240101.1",
    sdkVersion: "4.0.0",
    cliVersion: "4.0.0",
    startedAt: at,
    executedAt: at,
    completedAt: at,
    machinePreset: "small-1x",
    usageDurationMs: 1234,
    costInCents: 0.1 + 0.2,
    baseCostInCents: 0.5,
    lockedAt: at,
    lockedById: "task_1",
    lockedToVersionId: "worker_1",
    priorityMs: 10,
    concurrencyKey: "ck",
    delayUntil: at,
    queuedAt: at,
    ttl: "1h",
    expiredAt: at,
    maxAttempts: 5,
    lockedRetryConfig: { maxAttempts: { value: 5 } },
    oneTimeUseToken: "token",
    taskEventStore: "taskEvent",
    queueTimestamp: at,
    scheduleInstanceId: "sched_inst",
    scheduleId: "sched",
    bulkActionGroupIds: ["bulk_1"],
    logsDeletedAt: at,
    replayedFromTaskRunFriendlyId: "run_replayed",
    rootTaskRunId: "run_root",
    parentTaskRunId: "run_parent",
    parentTaskRunAttemptId: "attempt_parent",
    batchId: "batch_1",
    resumeParentOnCompletion: true,
    depth: 2,
    parentSpanId: "span_parent",
    runChainState: { chain: { depth: 2 } },
    seedMetadata: '{"seed":1}',
    seedMetadataType: "application/json",
    metadata: '{"meta":1}',
    metadataType: "application/json",
    metadataVersion: 4,
    annotations: { source: { kind: "api" } },
    isWarmStart: true,
    output: '{"out":1}',
    outputType: "application/json",
    error: { type: "BUILT_IN_ERROR", detail: { message: "boom" } },
    planType: "pro",
    maxDurationInSeconds: 60,
    realtimeStreamsVersion: "v2",
    realtimeStreams: ["stream_1"],
    streamBasinName: "basin",
    gates: "a json string",
    ...overrides,
  };
}

/** A row completed at `completedAt`, created two days before it. */
function completedRow(
  id: string,
  completedAt: string | number,
  overrides: Partial<ArchiveRow> = {}
) {
  const at = new Date(completedAt);
  return archiveRow({
    id,
    completedAt: at,
    createdAt: new Date(at.getTime() - 2 * DAY_MS),
    ...overrides,
  });
}

const input = (row: ArchiveRow, changeSequence: bigint | number): ArchiveUpsertInput => ({
  row,
  changeSequence: BigInt(changeSequence),
});
const held = (changeSequence: bigint | number) => ({
  kind: "held",
  changeSequence: BigInt(changeSequence),
});
const refused = (sqlState: string) => ({
  kind: "refused",
  reason: expect.stringMatching(new RegExp(`^${sqlState}: \\S`)),
});
const dayName = (at: Date) => `TaskRunArchive_${at.toISOString().slice(0, 10).replace(/-/g, "")}`;

type Log = { lsn: string; log: PgoutputMessage };
type RowChange = Extract<PgoutputMessage, { tag: "insert" | "update" | "delete" }>;

const rowChanges = (found: PgoutputMessage[]) =>
  found.filter(
    (m): m is RowChange => m.tag === "insert" || m.tag === "update" || m.tag === "delete"
  );

/** A reader subscribed to `table` through its root, with every action published. */
async function startReader(uri: string, redisOptions: RedisOptions, name: string, table: string) {
  const suffix = randomBytes(4).toString("hex");
  const client = new LogicalReplicationClient({
    name: `${name}_${suffix}`,
    slotName: `${name}_slot_${suffix}`,
    publicationName: `${name}_publication_${suffix}`,
    redisOptions,
    table,
    publishViaPartitionRoot: true,
    publicationActions: ["insert", "update", "delete", "truncate"],
    pgConfig: { connectionString: uri },
  });
  const logs: Log[] = [];
  const errors: Error[] = [];
  client.events.on("data", ({ lsn, log }) => {
    logs.push({ lsn, log });
  });
  client.events.on("error", (error) => {
    errors.push(error);
  });
  try {
    await client.subscribe();
  } catch (error) {
    // A failed subscribe can leave a retry scheduled: shut the client down before giving up.
    await client.shutdown();
    throw error;
  }
  return { client, logs, errors };
}

/** Starts readers for one test and stops every one that started, whatever failed after it. */
function readerPool(redisOptions: RedisOptions) {
  const started: LogicalReplicationClient[] = [];
  return {
    start: async (uri: string, name: string, table: string) => {
      const reader = await startReader(uri, redisOptions, name, table);
      started.push(reader.client);
      return reader;
    },
    stop: async () => {
      for (const client of started) await client.stop();
    },
  };
}

async function waitForLogs(
  logs: Log[],
  from: number,
  predicate: (found: PgoutputMessage[]) => boolean
): Promise<PgoutputMessage[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = logs.slice(from).map((l) => l.log);
    if (predicate(found)) return found;
    if (Date.now() > deadline) {
      throw new Error(`messages not received: ${JSON.stringify(found.map((m) => m.tag))}`);
    }
    await setTimeout(50);
  }
}

/** The archive's client, store and the helpers that read it and follow its reader. */
async function openArchive(archiveUri: string, logs: Log[], archiveColumns: string[]) {
  const client = new Client({ connectionString: archiveUri });
  await client.connect();
  const prisma = new RunArchivePrismaClient({ datasources: { db: { url: archiveUri } } });
  const store = new ArchiveRunStore({ writer: prisma as never, replica: prisma as never });

  const primaryRead = async (id: string) => {
    const { rows } = await client.query(`SELECT * FROM "public"."TaskRunArchive" WHERE "id" = $1`, [
      id,
    ]);
    return rows;
  };

  /** One upsert call in its own read-committed transaction, committed or rolled back. */
  const call = async (inputs: ArchiveUpsertInput[], end: "COMMIT" | "ROLLBACK" = "COMMIT") => {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      const answers = await upsert30(client, inputs);
      await client.query(end);
      return answers;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  };

  // Asserts what every row change must carry: the root's name, full identity, the archive's columns.
  // One cursor over the reader's messages: each window starts where the last one ended, so a
  // message that arrives between two windows is checked by the next one.
  let cursor = logs.length;

  const expectRoot = (change: RowChange) => {
    expect(change.relation.schema).toBe("public");
    expect(change.relation.name).toBe("TaskRunArchive");
    expect(change.relation.replicaIdentity).toBe("full");
    expect(change.relation.columns.map((c) => c.name).sort()).toEqual(archiveColumns);
  };

  /** A committed write of run `id`: its row changes, up to its commit, checked against reads. */
  const step = async (id: string, write: () => Promise<unknown>) => {
    const before = await primaryRead(id);
    const from = cursor;
    await write();
    const found = await waitForLogs(logs, from, (f) => f.some((m) => m.tag === "commit"));
    const end = found.findIndex((m) => m.tag === "commit");
    cursor = from + end + 1;
    const changes = rowChanges(found.slice(0, end));
    const after = await primaryRead(id);
    expect(after).toHaveLength(1);
    expect(changes).toHaveLength(1);
    const change = changes[0]!;
    expectRoot(change);
    if (change.tag === "delete") throw new Error(`a delete of ${id} was received`);
    expect(change.new).toEqual(after[0]);
    if (change.tag === "update") {
      expect(change.key).toBeNull();
      expect(before).toHaveLength(1);
      expect(change.old).toEqual(before[0]);
      return { tag: change.tag, new: change.new, old: change.old };
    }
    expect(change.tag).toBe("insert");
    expect(before).toHaveLength(0);
    return { tag: change.tag, new: change.new, old: null };
  };

  let markers = 0;
  /**
   * Runs `act`, then a marker upsert: the only row change from the cursor up to the marker's
   * commit must be the marker's insert.
   */
  const nothingSent = async (act: () => Promise<unknown>) => {
    const from = cursor;
    await act();
    const marker = completedRow(`run_marker_${markers++}`, "2031-03-20T10:00:00.000Z");
    expect(await call([input(marker, 1)])).toEqual(new Map([[marker.id, held(1)]]));
    const isMarker = (m: PgoutputMessage) => m.tag === "insert" && m.new.id === marker.id;
    const markerCommit = (f: PgoutputMessage[]) => {
      const at = f.findIndex(isMarker);
      return at < 0 ? -1 : f.findIndex((m, i) => i > at && m.tag === "commit");
    };
    const found = await waitForLogs(logs, from, (f) => markerCommit(f) >= 0);
    const end = markerCommit(found);
    cursor = from + end + 1;
    const changes = rowChanges(found.slice(0, end));
    expect(changes.map((m) => `${m.tag} ${m.tag === "delete" ? "" : m.new.id}`)).toEqual([
      `insert ${marker.id}`,
    ]);
    expectRoot(changes[0]!);
  };

  const close = async () => {
    await client.end();
    await prisma.$disconnect();
  };
  return { client, store, primaryRead, call, step, nothingSent, close };
}

/** Today's run columns (the run-ops `TaskRun`'s), and the archive's: those plus its own two. */
async function columnNames(uri17: string) {
  const pg = new Client({ connectionString: uri17 });
  await pg.connect();
  try {
    const { rows } = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'TaskRun'`
    );
    const today = rows.map((r) => r.column_name);
    expect(today.length).toBeGreaterThan(80);
    return [...today, "deleteAt", "changeSequence"].sort();
  } finally {
    await pg.end();
  }
}

const noDeleteOrTruncate = (logs: Log[]) =>
  expect(logs.filter((l) => l.log.tag === "delete" || l.log.tag === "truncate")).toEqual([]);

describe("archive replication through the partition root", () => {
  // Catches: a write that sends no message or more than one, a change arriving under a partition's
  // name or without its old row, a sequence moved by one of the four changes, a refused, rolled-back
  // or failed write sending anything, a partition made early behaving differently, or an archive
  // write reaching the run-ops source.
  runArchiveWithRunOpsAndRedisTest(
    "each committed write arrives once with its old row, and nothing else is sent",
    async ({ archiveUri, uri17, prisma17, redisOptions }) => {
      const archiveColumns = await columnNames(uri17);
      const readers = readerPool(redisOptions);
      let archive: Awaited<ReturnType<typeof openArchive>> | undefined;
      try {
        const runOps = await readers.start(uri17, "runops_src", "TaskRun");
        const reader = await readers.start(archiveUri, "archive_src", "TaskRunArchive");
        archive = await openArchive(archiveUri, reader.logs, archiveColumns);
        const { client, store, call, step, nothingSent, primaryRead } = archive;

        // A refused run alone makes the partition of its day, which then holds no row. The day is
        // fixed and mid-day, so run G a second later is in it too, and no other run is.
        const fDay = Date.parse("2032-06-15T12:00:00.000Z");
        const runF = { ...completedRow("run_f", fDay), status: "NOT_A_STATUS" } as never;
        await nothingSent(async () => {
          expect(await call([input(runF, 1)])).toEqual(new Map([["run_f", refused("22P02")]]));
        });
        const fPartition = dayName(new Date(fDay + RETENTION_30D));
        const { rows: fRows } = await client.query(
          `SELECT c.relreplident::text AS replident, i.inhparent::regclass::text AS parent,
                  (SELECT count(*)::int FROM "public"."${fPartition}") AS rows
             FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid
            WHERE c.oid = to_regclass($1)`,
          [`"public"."${fPartition}"`]
        );
        expect(fRows).toEqual([{ replident: "f", parent: '"TaskRunArchive"', rows: 0 }]);

        await nothingSent(async () => {
          const rolledBack = completedRow("run_rolled_back", "2031-03-16T10:00:00.000Z");
          expect(await call([input(rolledBack, 1)], "ROLLBACK")).toEqual(
            new Map([["run_rolled_back", held(1)]])
          );
        });
        const holder = new Client({ connectionString: archiveUri });
        await holder.connect();
        try {
          await holder.query(`SELECT pg_advisory_lock(hashtextextended('run_failed', 0))`);
          await nothingSent(async () => {
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            await client.query(`SET LOCAL lock_timeout = '300ms'`);
            await expect(
              upsert30(client, [input(completedRow("run_failed", "2031-03-17T10:00:00.000Z"), 1)])
            ).rejects.toMatchObject({ code: "55P03" });
            await client.query("ROLLBACK");
          });
        } finally {
          await holder.end();
        }
        for (const id of ["run_f", "run_rolled_back", "run_failed"]) {
          expect(await primaryRead(id), id).toEqual([]);
        }

        // Run A: a copy, a resend, a re-copy, then each of the four changes.
        const a = completedRow("run_a", "2031-03-15T10:00:00.000Z");
        const insertA = await step("run_a", async () =>
          expect(await call([input(a, 5)])).toEqual(new Map([["run_a", held(5)]]))
        );
        expect(insertA.tag).toBe("insert");
        expect(insertA.new.changeSequence).toBe("5");
        await nothingSent(async () =>
          expect(await call([input(a, 5)])).toEqual(new Map([["run_a", held(5)]]))
        );
        const recopy = await step("run_a", async () =>
          expect(
            await call([input({ ...a, status: "COMPLETED_SUCCESSFULLY", output: '{"out":2}' }, 9)])
          ).toEqual(new Map([["run_a", held(9)]]))
        );
        expect(recopy.tag).toBe("update");
        expect(recopy.new.changeSequence).toBe("9");
        expect(recopy.old!.changeSequence).toBe("5");
        expect(recopy.new.status).toBe("COMPLETED_SUCCESSFULLY");

        const changes: [string, () => Promise<unknown>][] = [
          ["pushTags", () => store.pushTags("run_a", ["late"], { runtimeEnvironmentId: "env_1" })],
          ["recordBulkActionMembership", () => store.recordBulkActionMembership("run_a", "bulk_2")],
          [
            "clearIdempotencyKey",
            async () =>
              expect(
                await store.clearIdempotencyKey({
                  byId: { runId: "run_a", idempotencyKey: "idem" },
                })
              ).toEqual({ count: 1 }),
          ],
          [
            "updateMetadata",
            () =>
              store.updateMetadata(
                "run_a",
                { metadata: '{"m":1}', metadataVersion: { increment: 1 }, updatedAt: new Date() },
                {}
              ),
          ],
          [
            "updateMetadata with expected version",
            async () => {
              const [{ metadataVersion }] = await primaryRead("run_a");
              expect(
                await store.updateMetadata(
                  "run_a",
                  {
                    metadata: '{"m":2}',
                    metadataVersion: { increment: 1 },
                    updatedAt: new Date(),
                  },
                  { expectedMetadataVersion: metadataVersion }
                )
              ).toEqual({ count: 1 });
            },
          ],
        ];
        for (const [name, change] of changes) {
          const update = await step("run_a", change);
          expect(update.tag, name).toBe("update");
          expect(update.old!.changeSequence, name).toBe("9");
          expect(update.new.changeSequence, name).toBe("9");
        }

        // Run G lands in F's partition, made long before its first row.
        const g = completedRow("run_g", fDay + 1000);
        const insertG = await step("run_g", async () =>
          expect(await call([input(g, 1)])).toEqual(new Map([["run_g", held(1)]]))
        );
        expect(insertG.tag).toBe("insert");
        const tagG = await step("run_g", () =>
          store.pushTags("run_g", ["g"], { runtimeEnvironmentId: "env_1" })
        );
        expect(tagG.tag).toBe("update");
        expect(tagG.old!.changeSequence).toBe(tagG.new.changeSequence);
        const { rows: gRows } = await client.query(
          `SELECT tableoid::regclass::text AS partition FROM "public"."TaskRunArchive" WHERE "id" = 'run_g'`
        );
        expect(gRows).toEqual([{ partition: `"${fPartition}"` }]);
        await nothingSent(async () => {});
        noDeleteOrTruncate(reader.logs);
        expect(reader.errors).toEqual([]);

        // The run-ops source: its only row change in the whole test is this insert.
        await prisma17.taskRun.create({
          data: {
            id: "run_ops_marker",
            friendlyId: "run_ops_marker",
            engine: "V2",
            status: "COMPLETED_SUCCESSFULLY",
            runtimeEnvironmentId: "env_1",
            environmentType: "DEVELOPMENT",
            organizationId: "org_1",
            projectId: "project_1",
            taskIdentifier: "archive-task",
            payload: "{}",
            payloadType: "application/json",
            traceContext: {},
            traceId: "trace_ops",
            spanId: "span_ops",
            queue: "task/archive-task",
            isTest: false,
            taskEventStore: "taskEvent",
            depth: 0,
            completedAt: new Date(),
          },
        });
        const opsFound = await waitForLogs(runOps.logs, 0, (f) =>
          f.some((m) => m.tag === "insert" && m.new.id === "run_ops_marker")
        );
        const opsChanges = rowChanges(opsFound);
        expect(opsChanges.map((m) => [m.tag, m.relation.name, (m as any).new?.id])).toEqual([
          ["insert", "TaskRun", "run_ops_marker"],
        ]);
        expect(runOps.errors).toEqual([]);
      } finally {
        await readers.stop();
        await archive?.close();
      }
    }
  );

  // Catches: an out-of-line value an update did not change arriving empty or missing in the new
  // row (the feed reads the new row), or the old row not carrying it.
  runArchiveWithRunOpsAndRedisTest(
    "unchanged large values arrive whole in the old and new rows",
    async ({ archiveUri, uri17, redisOptions }) => {
      const archiveColumns = await columnNames(uri17);
      const readers = readerPool(redisOptions);
      let archive: Awaited<ReturnType<typeof openArchive>> | undefined;
      try {
        const reader = await readers.start(archiveUri, "archive_toast", "TaskRunArchive");
        archive = await openArchive(archiveUri, reader.logs, archiveColumns);
        const { client, store, call, step, nothingSent } = archive;
        const large = () => randomBytes(9 * 1024).toString("base64");
        const payload = large();
        const output = large();
        const error = { message: large() };
        expect(payload.length).toBeGreaterThanOrEqual(12 * 1024);
        const l = completedRow("run_l", "2031-04-02T10:00:00.000Z", {
          status: "COMPLETED_WITH_ERRORS",
          payload,
          output,
          error,
        });
        await step("run_l", async () =>
          expect(await call([input(l, 1)])).toEqual(new Map([["run_l", held(1)]]))
        );
        const partition = dayName(new Date(Date.parse("2031-04-02T10:00:00.000Z") + RETENTION_30D));
        const { rows: toast } = await client.query<{ toast: string }>(
          `SELECT reltoastrelid::regclass::text AS toast FROM pg_class WHERE oid = to_regclass($1)`,
          [`"public"."${partition}"`]
        );
        const { rows: toastRows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${toast[0]!.toast}`
        );
        expect(toastRows[0]!.n).toBeGreaterThan(0);

        for (const change of [
          () => store.pushTags("run_l", ["large"], { runtimeEnvironmentId: "env_1" }),
          () => store.recordBulkActionMembership("run_l", "bulk_large"),
          () =>
            store.updateMetadata(
              "run_l",
              { metadata: '{"m":1}', metadataVersion: { increment: 1 }, updatedAt: new Date() },
              {}
            ),
        ]) {
          const update = await step("run_l", change);
          expect(update.tag).toBe("update");
          for (const row of [update.new, update.old!]) {
            expect(row.payload).toEqual(payload);
            expect(row.output).toEqual(output);
            expect(row.error).toEqual(error);
          }
        }
        await nothingSent(async () => {});
        noDeleteOrTruncate(reader.logs);
      } finally {
        await readers.stop();
        await archive?.close();
      }
    }
  );
});
