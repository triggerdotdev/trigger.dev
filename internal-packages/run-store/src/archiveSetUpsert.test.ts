import { runArchivePostgresTest } from "@internal/testcontainers";
import { createServer } from "node:net";
import { Client, Pool, types } from "pg";
import { describe, expect } from "vitest";
import { createArchiveSetUpsert } from "./archiveSetUpsert.js";
import type {
  ArchiveRow,
  ArchiveSession,
  ArchiveSetUpsert,
  ArchiveUpsertInput,
} from "./outflowArchive.js";

const DAY_MS = 86_400_000;
const RETENTION_30D = 2_592_000_000;
const RETENTION_36H = 129_600_000;
const upsert30 = createArchiveSetUpsert({ retentionMs: RETENTION_30D });
const upsert36h = createArchiveSetUpsert({ retentionMs: RETENTION_36H });

// The archive stores UTC wall-clock times in `timestamp` columns: read them back as UTC.
const getTypeParser = ((oid: number, format?: "text" | "binary") =>
  oid === types.builtins.TIMESTAMP
    ? (value: string) => new Date(`${value.replace(" ", "T")}Z`)
    : types.getTypeParser(oid, format)) as typeof types.getTypeParser;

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

/** A row whose fields hold values the type does not allow, to plant a refusal. */
const plantedRow = (row: ArchiveRow, fields: Record<string, unknown>) =>
  ({ ...row, ...fields }) as unknown as ArchiveRow;

const input = (row: ArchiveRow, changeSequence: bigint | number): ArchiveUpsertInput => ({
  row,
  changeSequence: BigInt(changeSequence),
});
const held = (changeSequence: bigint | number) => ({
  kind: "held",
  changeSequence: BigInt(changeSequence),
});

/** Opens a client and checks that `archiveRow` sets every run column of the table. */
async function withArchive<T>(uri: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: uri, types: { getTypeParser } });
  await client.connect();
  try {
    const { rows } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'TaskRunArchive'
          AND column_name NOT IN ('deleteAt', 'changeSequence')`
    );
    expect(Object.keys(archiveRow({ id: "shape" })).sort()).toEqual(
      rows.map((row) => row.column_name).sort()
    );
    return await fn(client);
  } finally {
    await client.end();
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

async function readRows(client: Client, id: string) {
  const { rows } = await client.query(
    `SELECT *, tableoid::regclass::text AS partition, xmin::text AS xmin
       FROM "public"."TaskRunArchive" WHERE "id" = $1`,
    [id]
  );
  return rows;
}

async function readRow(client: Client, id: string) {
  const rows = await readRows(client, id);
  expect(rows, id).toHaveLength(1);
  return rows[0]!;
}

/** The row's run columns, without the archive's own columns. */
function runColumns(row: Record<string, unknown>) {
  const { deleteAt, changeSequence, partition, xmin, ...fields } = row;
  return fields;
}

async function partitions(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = '"public"."TaskRunArchive"'::regclass ORDER BY 1`
  );
  return rows.map((row) => row.name);
}

const dayName = (at: Date) => `TaskRunArchive_${at.toISOString().slice(0, 10).replace(/-/g, "")}`;

describe("archive set upsert", () => {
  // Catches: a resend or an equal or lower sequence rewriting the held row, two rows for one
  // run, a sequence above 2^53 losing precision, or an update moving the row's partition.
  runArchivePostgresTest(
    "keeps one row per run at the highest sequence sent",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const a = completedRow("run_a", "2031-03-15T10:00:00.000Z");
        expect(await call(client, [input(a, 5)])).toEqual(new Map([["run_a", held(5)]]));
        expect(await call(client, [input(a, 5)])).toEqual(new Map([["run_a", held(5)]]));
        expect(await call(client, [input(a, 5)])).toEqual(new Map([["run_a", held(5)]]));
        const first = await readRow(client, "run_a");
        expect(runColumns(first)).toEqual(a);
        expect(first.changeSequence).toBe("5");

        const sameSequence = { ...a, runTags: ["other"] };
        expect(await call(client, [input(sameSequence, 5)])).toEqual(new Map([["run_a", held(5)]]));
        const after = await readRow(client, "run_a");
        expect(after.xmin).toBe(first.xmin);
        expect(runColumns(after)).toEqual(a);

        const a2 = completedRow("run_a2", "2031-03-15T10:00:00.000Z");
        const resultRows: Record<string, unknown>[] = [];
        const recording: ArchiveSession = {
          query: async (text, values) => {
            const result = await client.query(text, values);
            resultRows.push(...result.rows);
            return result;
          },
        };
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const twice = await upsert30(recording, [input(a2, 5), input(a2, 5)]);
        await client.query("COMMIT");
        expect(resultRows).toEqual([
          { runId: "run_a2", changeSequence: "5", refusal: null },
          { runId: "run_a2", changeSequence: "5", refusal: null },
        ]);
        expect(twice).toEqual(new Map([["run_a2", held(5)]]));
        await readRow(client, "run_a2");

        const n = 9007199254740993n;
        const b = completedRow("run_b", "2031-03-15T10:00:00.000Z");
        expect(await call(client, [input(b, n)])).toEqual(new Map([["run_b", held(n)]]));
        const firstB = await readRow(client, "run_b");
        const next = {
          ...b,
          runTags: [...b.runTags, "added"],
          idempotencyKey: null,
          idempotencyKeyExpiresAt: null,
          updatedAt: new Date("2031-03-16T00:00:00.000Z"),
        };
        expect(await call(client, [input(next, n + 1n)])).toEqual(
          new Map([["run_b", held(n + 1n)]])
        );
        const updated = await readRow(client, "run_b");
        expect(runColumns(updated)).toEqual(next);
        expect(updated.changeSequence).toBe((n + 1n).toString());
        expect(updated.deleteAt).toEqual(firstB.deleteAt);
        expect(updated.partition).toBe(firstB.partition);

        expect(await call(client, [input(b, n)])).toEqual(new Map([["run_b", held(n + 1n)]]));
        const late = await readRow(client, "run_b");
        expect(late.xmin).toBe(updated.xmin);
        expect(runColumns(late)).toEqual(next);
      });
    }
  );

  // Catches: a run sent twice in one set answered by whichever of its copies the function
  // answered last, so a refused stale copy hides the newer copy the archive holds.
  runArchivePostgresTest(
    "answers a run sent twice in one set with the copy it holds",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const malformed = (id: string) =>
          plantedRow(completedRow(id, "2031-03-15T10:00:00.000Z"), { status: "NOT_A_STATUS" });
        const d1 = completedRow("run_d1", "2031-03-15T10:00:00.000Z");
        const d2 = completedRow("run_d2", "2031-03-15T10:00:00.000Z");
        const answers = await call(client, [
          input(d1, 5),
          input(malformed("run_d1"), 4),
          input(malformed("run_d2"), 4),
          input(d2, 5),
        ]);
        expect(answers).toEqual(
          new Map([
            ["run_d1", held(5)],
            ["run_d2", held(5)],
          ])
        );
        expect(runColumns(await readRow(client, "run_d1"))).toEqual(d1);
        expect(runColumns(await readRow(client, "run_d2"))).toEqual(d2);
      });
    }
  );

  // Catches: the update of a held run locking, and so visiting, every day partition instead of
  // the held row's own.
  runArchivePostgresTest(
    "updates a held run in its own day partition only",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const days = ["2031-03-10", "2031-03-11", "2031-03-12"];
        const rows = days.map((day, i) => completedRow(`run_l${i}`, `${day}T10:00:00.000Z`));
        await call(
          client,
          rows.map((row) => input(row, 1))
        );
        expect(await partitions(client)).toHaveLength(3);
        const own = String((await readRow(client, "run_l1")).partition).replace(/"/g, "");

        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        try {
          const next = { ...rows[1]!, runTags: ["updated"] };
          expect(await upsert30(client, [input(next, 2)])).toEqual(new Map([["run_l1", held(2)]]));
          const { rows: locked } = await client.query<{ name: string }>(
            `SELECT c.relname::text AS name FROM pg_locks l
               JOIN pg_class c ON c.oid = l.relation
               JOIN pg_inherits i ON i.inhrelid = c.oid
              WHERE l.pid = pg_backend_pid() AND l.mode = 'RowExclusiveLock'
                AND i.inhparent = '"public"."TaskRunArchive"'::regclass
              ORDER BY 1`
          );
          expect(locked.map((row) => row.name)).toEqual([own]);
        } finally {
          await client.query("ROLLBACK");
        }
      });
    }
  );

  // Catches: deleteAt from the wrong time, from the clock, from the idempotency key's expiry or
  // from a fixed retention, or recomputed when a later copy arrives with another retention.
  runArchivePostgresTest(
    "computes deleteAt once from completion and retention",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const a = completedRow("run_t3a", "2031-03-15T23:30:00.123Z");
        const b = archiveRow({
          id: "run_t3b",
          completedAt: null,
          createdAt: new Date("2031-03-10T05:00:00.000Z"),
        });
        const c = completedRow("run_t3c", "2031-05-01T08:00:00.000Z", {
          idempotencyKeyExpiresAt: new Date(Date.parse("2031-05-01T08:00:00.000Z") + 1000 * DAY_MS),
        });
        const answers = await call(client, [input(a, 1), input(b, 1), input(c, 1)]);
        expect(answers).toEqual(
          new Map([
            ["run_t3a", held(1)],
            ["run_t3b", held(1)],
            ["run_t3c", held(1)],
          ])
        );
        const rowA = await readRow(client, "run_t3a");
        expect(rowA.deleteAt.toISOString()).toBe("2031-04-14T23:30:00.123Z");
        expect(rowA.partition).toBe('"TaskRunArchive_20310414"');
        const rowB = await readRow(client, "run_t3b");
        expect(rowB.deleteAt.toISOString()).toBe("2031-04-09T05:00:00.000Z");
        expect(rowB.partition).toBe('"TaskRunArchive_20310409"');
        expect((await readRow(client, "run_t3c")).deleteAt.toISOString()).toBe(
          "2031-05-31T08:00:00.000Z"
        );

        const d = completedRow("run_t3d", "2031-03-15T23:30:00.000Z");
        expect(await call(client, [input(d, 1)], upsert36h)).toEqual(
          new Map([["run_t3d", held(1)]])
        );
        const rowD = await readRow(client, "run_t3d");
        expect(rowD.deleteAt.toISOString()).toBe("2031-03-17T11:30:00.000Z");
        expect(rowD.partition).toBe('"TaskRunArchive_20310317"');

        const e = { ...a, runTags: [...a.runTags, "added"] };
        expect(await call(client, [input(e, 2)], upsert36h)).toEqual(
          new Map([["run_t3a", held(2)]])
        );
        const rowE = await readRow(client, "run_t3a");
        expect(runColumns(rowE)).toEqual(e);
        expect(rowE.deleteAt.toISOString()).toBe("2031-04-14T23:30:00.123Z");
        expect(rowE.partition).toBe(rowA.partition);

        const f = { ...e, idempotencyKey: null, idempotencyKeyExpiresAt: null };
        expect(await call(client, [input(f, 3)])).toEqual(new Map([["run_t3a", held(3)]]));
        const rowF = await readRow(client, "run_t3a");
        expect(runColumns(rowF)).toEqual(f);
        expect(rowF.deleteAt.toISOString()).toBe("2031-04-14T23:30:00.123Z");
        expect(rowF.partition).toBe(rowA.partition);
      });
    }
  );

  // Catches: one bad row failing the set or being stored, a refusal for an error outside
  // classes 22 and 23, a lower sequence overwriting a higher one, or a row's times making the
  // partition step raise or make a partition for a time it cannot use.
  runArchivePostgresTest(
    "answers each run of a set and refuses only rows Postgres rejects",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const firstDay = Date.parse("2032-01-01T06:00:00.000Z");
        const ids = Array.from({ length: 499 }, (_, i) => `run_${String(i).padStart(4, "0")}`);
        const rowOf = (id: string, i: number) => completedRow(id, firstDay + (i % 10) * DAY_MS);
        const higher = ids.filter((_, i) => i % 5 === 0);
        expect(higher).toHaveLength(100);
        await call(
          client,
          higher.map((id) => input(rowOf(id, ids.indexOf(id)), 50))
        );

        const planted = plantedRow(completedRow("run_0250x", firstDay + 10 * DAY_MS), {
          status: "NOT_A_STATUS",
        });
        // Out of run id order: a fixed shuffle.
        const set = [...ids.map((id, i) => input(rowOf(id, i), 10)), input(planted, 10)];
        for (let i = set.length - 1, seed = 7; i > 0; i--) {
          seed = (seed * 48271) % 2147483647;
          const j = seed % (i + 1);
          [set[i], set[j]] = [set[j]!, set[i]!];
        }
        expect(set.map((s) => s.row.id)).not.toEqual([...set.map((s) => s.row.id)].sort());

        const answers = await call(client, set);
        expect(answers.size).toBe(500);
        const { rows } = await client.query<{ id: string; changeSequence: string }>(
          `SELECT "id", "changeSequence" FROM "public"."TaskRunArchive" WHERE "id" = ANY($1::text[])`,
          [[...ids, "run_0250x"]]
        );
        const stored = new Map(rows.map((row) => [row.id, BigInt(row.changeSequence)]));
        expect(stored.size).toBe(499);
        for (const id of ids) {
          const expected = higher.includes(id) ? 50n : 10n;
          expect(stored.get(id), id).toBe(expected);
          expect(answers.get(id), id).toEqual(held(expected));
        }
        expect(answers.get("run_0250x")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^22P02: \S/),
        });
        expect(await partitions(client)).toContain(dayName(new Date(firstDay + 40 * DAY_MS)));

        const second = await call(client, [
          input(plantedRow(completedRow("run_s1", firstDay), { completedAt: "not a date" }), 1),
          input(plantedRow(completedRow("run_s2", firstDay), { friendlyId: null }), 1),
          input(completedRow("run_s3", firstDay), 1),
        ]);
        expect(second.get("run_s1")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^22007: \S/),
        });
        expect(second.get("run_s2")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^23502: \S/),
        });
        expect(second.get("run_s3")).toEqual(held(1));
        expect(await readRows(client, "run_s1")).toHaveLength(0);
        expect(await readRows(client, "run_s2")).toHaveLength(0);
        expect(runColumns(await readRow(client, "run_s3"))).toEqual(
          completedRow("run_s3", firstDay)
        );

        // Each refused row's creation time falls on a day with no partition, so a time used in
        // place of the one it cannot use would make one. A day before year 1000 gets no partition.
        const before = await partitions(client);
        const createdAt = new Date("2033-06-01T00:00:00.000Z");
        const third = await call(client, [
          input(
            plantedRow(archiveRow({ id: "run_t1", completedAt: null }), {
              createdAt: "not a date",
            }),
            1
          ),
          input(
            plantedRow(archiveRow({ id: "run_t2", createdAt }), { completedAt: "infinity" }),
            1
          ),
          input(
            plantedRow(archiveRow({ id: "run_t3", createdAt }), {
              completedAt: "294276-12-30 00:00:00",
            }),
            1
          ),
          input(completedRow("run_t4", firstDay + DAY_MS), 1),
          input(completedRow("run_t5", firstDay + 2 * DAY_MS), 1),
          input(
            plantedRow(archiveRow({ id: "run_t6", createdAt }), {
              completedAt: "0999-06-01 00:00:00",
            }),
            1
          ),
        ]);
        expect(third.get("run_t1")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^22007: \S/),
        });
        expect(third.get("run_t2")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^23514: \S/),
        });
        expect(third.get("run_t3")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^22008: \S/),
        });
        expect(third.get("run_t6")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^23514: \S/),
        });
        expect(third.get("run_t4")).toEqual(held(1));
        expect(third.get("run_t5")).toEqual(held(1));
        for (const id of ["run_t1", "run_t2", "run_t3", "run_t6"]) {
          expect(await readRows(client, id), id).toHaveLength(0);
        }
        expect(await partitions(client)).toEqual(before);
      });
    }
  );

  // Catches: an unreachable database or a lock wait cut by the caller's timeout answered as a
  // refusal, or a failed call leaving any of its rows behind.
  runArchivePostgresTest(
    "fails the whole call on any error that is not the row's content",
    async ({ archiveUri }) => {
      const closedPort = await new Promise<number>((resolve) => {
        const server = createServer().listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          server.close(() => resolve(port));
        });
      });
      const unreachable = new Pool({
        connectionString: `postgresql://postgres:postgres@127.0.0.1:${closedPort}/archive`,
      });
      try {
        await expect(
          upsert30(unreachable, [input(completedRow("run_x", "2031-03-15T10:00:00.000Z"), 1)])
        ).rejects.toThrow();
      } finally {
        await unreachable.end();
      }

      await withArchive(archiveUri, async (client) => {
        const holder = new Client({ connectionString: archiveUri });
        await holder.connect();
        try {
          await holder.query(`SELECT pg_advisory_lock(hashtextextended('run_z', 0))`);
          const set = [
            input(completedRow("run_y", "2031-03-15T10:00:00.000Z"), 1),
            input(completedRow("run_z", "2031-03-15T10:00:00.000Z"), 1),
          ];
          await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          await client.query(`SET LOCAL lock_timeout = '300ms'`);
          await expect(upsert30(client, set)).rejects.toMatchObject({ code: "55P03" });
          await client.query("ROLLBACK");
          expect(await readRows(client, "run_y")).toHaveLength(0);
          expect(await readRows(client, "run_z")).toHaveLength(0);

          await holder.query(`SELECT pg_advisory_unlock(hashtextextended('run_z', 0))`);
          expect(await call(client, set)).toEqual(
            new Map([
              ["run_y", held(1)],
              ["run_z", held(1)],
            ])
          );
        } finally {
          await holder.end();
        }
      });
    }
  );

  // Catches: a call failing, or making or attaching a table, for a day whose table is detached
  // or has a detach pending, instead of refusing that day's runs alone.
  runArchivePostgresTest(
    "refuses the runs of a day being dropped and makes no table for it",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        const dayD = "2033-02-10";
        await client.query(
          `CREATE TABLE "public"."TaskRunArchive_20330210" (LIKE "public"."TaskRunArchive" INCLUDING ALL)`
        );
        const answers = await call(client, [
          input(completedRow("run_d", Date.parse(`${dayD}T09:00:00.000Z`) - RETENTION_30D), 1),
          input(
            completedRow("run_early", Date.parse("2033-02-05T09:00:00.000Z") - RETENTION_30D),
            1
          ),
        ]);
        expect(answers.get("run_d")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^23514: \S/),
        });
        expect(answers.get("run_early")).toEqual(held(1));
        expect(await readRows(client, "run_d")).toHaveLength(0);
        expect(await partitions(client)).toEqual(["TaskRunArchive_20330205"]);
        const { rows: unattached } = await client.query(
          `SELECT (SELECT count(*)::int FROM "public"."TaskRunArchive_20330210") AS rows,
                (SELECT count(*)::int FROM pg_inherits
                  WHERE inhrelid = '"public"."TaskRunArchive_20330210"'::regclass) AS parents`
        );
        expect(unattached).toEqual([{ rows: 0, parents: 0 }]);

        // Day E with a detach left pending: stopped by its timeout while a reader holds the table.
        const dayE = Date.parse("2033-03-10T09:00:00.000Z") - RETENTION_30D;
        const present = Date.parse("2033-03-12T09:00:00.000Z") - RETENTION_30D;
        await call(client, [
          input(completedRow("run_e0", dayE), 1),
          input(completedRow("run_p0", present), 1),
        ]);
        const reader = new Client({ connectionString: archiveUri });
        const detacher = new Client({ connectionString: archiveUri });
        await reader.connect();
        await detacher.connect();
        try {
          await reader.query("BEGIN");
          await reader.query(`SELECT count(*) FROM "public"."TaskRunArchive"`);
          await detacher.query(`SET statement_timeout = '1s'`);
          await expect(
            detacher.query(
              `ALTER TABLE "public"."TaskRunArchive" DETACH PARTITION "public"."TaskRunArchive_20330310" CONCURRENTLY`
            )
          ).rejects.toMatchObject({ code: "57014" });
          await reader.query("COMMIT");
        } finally {
          await reader.end();
          await detacher.end();
        }
        const pending = `SELECT count(*)::int AS n FROM pg_inherits
                        WHERE inhrelid = '"public"."TaskRunArchive_20330310"'::regclass AND inhdetachpending`;
        expect((await client.query(pending)).rows).toEqual([{ n: 1 }]);
        const tablesBefore = await client.query(
          `SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'TaskRunArchive_2033031%' AND relkind = 'r'`
        );

        const onPending = await call(client, [
          input(completedRow("run_e1", dayE + 1000), 1),
          input(completedRow("run_p1", present + 1000), 1),
        ]);
        expect(onPending.get("run_e1")).toEqual({
          kind: "refused",
          reason: expect.stringMatching(/^23514: \S/),
        });
        expect(onPending.get("run_p1")).toEqual(held(1));
        expect(await readRows(client, "run_e1")).toHaveLength(0);
        expect((await client.query(pending)).rows).toEqual([{ n: 1 }]);
        expect(
          (
            await client.query(
              `SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'TaskRunArchive_2033031%' AND relkind = 'r'`
            )
          ).rows
        ).toEqual(tablesBefore.rows);
      });
    }
  );

  // Catches: a missing partition failing the call, a partition with the wrong bounds, owner,
  // replica identity or indexes, a default partition, or any other relation made.
  runArchivePostgresTest(
    "makes the partition of each deleteAt day on demand",
    async ({ archiveUri }) => {
      await withArchive(archiveUri, async (client) => {
        expect(await partitions(client)).toEqual([]);
        // Fixed, distinct days: one year before a fixed reference day, that day, a month end, a
        // leap day, both sides of a year boundary, and ten years after the reference day. The
        // upsert does not read the clock, so a fixed reference day covers the same range as
        // today would, and no run date can make two of them the same day.
        const days = [
          Date.parse("2025-12-09T00:00:00.000Z"),
          Date.parse("2026-12-09T00:00:00.000Z"),
          Date.parse("2027-04-30T00:00:00.000Z"),
          Date.parse("2028-02-29T00:00:00.000Z"),
          Date.parse("2029-12-31T00:00:00.000Z"),
          Date.parse("2030-01-01T00:00:00.000Z"),
          Date.parse("2036-12-09T00:00:00.000Z"),
        ];
        expect(new Set(days).size).toBe(days.length);
        // deleteAt late in each day, so a bound a day off would not take it.
        const rowsOf = (sequence: number) =>
          days.map((day, i) =>
            input(completedRow(`run_day_${i}`, day + 23 * 3_600_000 - RETENTION_30D), sequence)
          );
        const answers = await call(client, rowsOf(1));
        expect([...answers.values()]).toEqual(days.map(() => held(1)));

        const names = days.map((day) => dayName(new Date(day))).sort();
        expect(await partitions(client)).toEqual(names);
        for (const [i, day] of days.entries()) {
          expect((await readRow(client, `run_day_${i}`)).partition).toBe(
            `"${dayName(new Date(day))}"`
          );
          const next = new Date(day + DAY_MS).toISOString().slice(0, 10);
          const { rows } = await client.query(
            `SELECT pg_get_expr(c.relpartbound, c.oid) AS bound, i.inhdetachpending AS pending,
                  c.relreplident::text AS replident, c.relowner = p.relowner AS "sameOwner"
             FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid JOIN pg_class p ON p.oid = i.inhparent
            WHERE c.oid = to_regclass($1) AND p.oid = '"public"."TaskRunArchive"'::regclass`,
            [`"public"."${dayName(new Date(day))}"`]
          );
          expect(rows).toEqual([
            {
              bound: `FOR VALUES FROM ('${new Date(day).toISOString().slice(0, 10)} 00:00:00') TO ('${next} 00:00:00')`,
              pending: false,
              replident: "f",
              sameOwner: true,
            },
          ]);
          const { rows: indexes } = await client.query(
            `SELECT (SELECT array_agg(parent.inhparent::regclass::text ORDER BY parent.inhparent::regclass::text)
                     FROM pg_index x LEFT JOIN pg_inherits parent ON parent.inhrelid = x.indexrelid
                    WHERE x.indrelid = to_regclass($1)) AS attached,
                  (SELECT array_agg(x.indexrelid::regclass::text ORDER BY x.indexrelid::regclass::text)
                     FROM pg_index x WHERE x.indrelid = '"public"."TaskRunArchive"'::regclass) AS parents`,
            [`"public"."${dayName(new Date(day))}"`]
          );
          expect(indexes[0].parents).toHaveLength(10);
          expect(indexes[0].attached).toEqual(indexes[0].parents);
        }
        const { rows: defaults } = await client.query(
          `SELECT partdefid::int AS id FROM pg_partitioned_table WHERE partrelid = '"public"."TaskRunArchive"'::regclass`
        );
        expect(defaults).toEqual([{ id: 0 }]);

        expect([...(await call(client, rowsOf(2))).values()]).toEqual(days.map(() => held(2)));
        expect(await partitions(client)).toEqual(names);

        const { rows: relations } = await client.query<{ name: string; partition: boolean }>(
          `SELECT c.relname::text AS name, c.relispartition AS partition FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind NOT IN ('i', 'I') ORDER BY 1`
        );
        expect(relations).toEqual([
          { name: "TaskRunArchive", partition: false },
          ...names.map((name) => ({ name, partition: true })),
        ]);
        for (const { name } of relations.slice(1)) expect(name).toMatch(/^TaskRunArchive_\d{8}$/);
      });
    }
  );

  // Catches: the upsert's column lists fixed when the function was created, so a run column
  // added to the table is dropped from every copy.
  runArchivePostgresTest("reads the table's columns at each call", async ({ archiveUri }) => {
    await withArchive(archiveUri, async (client) => {
      await call(client, [input(completedRow("run_c0", "2031-03-15T10:00:00.000Z"), 1)]);
      await client.query(`ALTER TABLE "public"."TaskRunArchive" ADD COLUMN "addedForTest" text`);
      const row = completedRow("run_c1", "2031-03-15T10:00:00.000Z");
      await call(client, [input(plantedRow(row, { addedForTest: "first" }), 1)]);
      expect((await readRow(client, "run_c1")).addedForTest).toBe("first");
      await call(client, [input(plantedRow(row, { addedForTest: "second" }), 2)]);
      expect((await readRow(client, "run_c1")).addedForTest).toBe("second");
    });
  });

  // Catches: the factory sending more than one statement (transaction control or a setting), a
  // sequence sent as a Number and rounded, or an answer mapped to the wrong kind.
  runArchivePostgresTest("sends one statement and maps its answers", async ({ archiveUri }) => {
    await withArchive(archiveUri, async (client) => {
      const statements: { text: string; values?: unknown[] }[] = [];
      const session: ArchiveSession = {
        query: (text, values) => {
          statements.push({ text, values });
          return client.query(text, values);
        },
      };
      const run = async (upsert: ArchiveSetUpsert, inputs: ArchiveUpsertInput[]) => {
        statements.length = 0;
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const answers = await upsert(session, inputs);
        await client.query("COMMIT");
        return answers;
      };
      const statement = `SELECT "runId", "changeSequence", "refusal" FROM "archiveUpsert"($1::jsonb, $2::bigint)`;
      const n = 9007199254740993n;
      const first = completedRow("run_f1", "2031-03-15T10:00:00.000Z");
      const second = plantedRow(completedRow("run_f2", "2031-03-15T10:00:00.000Z"), {
        status: "NOT_A_STATUS",
      });

      const answers = await run(upsert30, [input(first, n), input(second, 3)]);
      expect(statements).toHaveLength(1);
      expect(statements[0]!.text).toBe(statement);
      expect(statements[0]!.values).toHaveLength(2);
      expect(typeof statements[0]!.values![0]).toBe("string");
      expect(JSON.parse(statements[0]!.values![0] as string)).toEqual([
        { row: JSON.parse(JSON.stringify(first)), changeSequence: "9007199254740993" },
        { row: JSON.parse(JSON.stringify(second)), changeSequence: "3" },
      ]);
      expect(statements[0]!.values![1]).toBe("2592000000");
      expect(answers).toEqual(
        new Map([
          ["run_f1", held(n)],
          ["run_f2", { kind: "refused", reason: expect.stringMatching(/^22P02: \S/) }],
        ])
      );

      expect(await run(upsert30, [])).toEqual(new Map());
      expect(statements).toEqual([{ text: statement, values: ["[]", "2592000000"] }]);
    });
  });
});
