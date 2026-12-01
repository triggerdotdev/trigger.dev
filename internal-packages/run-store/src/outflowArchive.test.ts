import { randomBytes } from "node:crypto";
import type { RunOpsPrismaClient } from "@internal/run-ops-database";
import { heteroRunOpsPostgresTest } from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import {
  copyAndConfirm,
  OutflowArchiveWriter,
  toArchiveRow,
  type ArchiveCopyRecord,
  type ArchiveSetUpsert,
} from "./outflowArchive.js";
import { startArchiveProxy } from "./testFixtures/archiveProxy.js";
import {
  ARCHIVE_STAND_IN_REFUSED_TASK,
  archiveStandInUpsert,
  createArchiveRole,
  createArchiveStandIn,
  readArchiveRow,
} from "./testFixtures/archiveStandIn.js";

// run-store cannot import run-engine; these are getFinalRunStatuses().
const FINAL_STATUSES = [
  "CANCELED",
  "INTERRUPTED",
  "COMPLETED_SUCCESSFULLY",
  "COMPLETED_WITH_ERRORS",
  "SYSTEM_FAILURE",
  "CRASHED",
  "EXPIRED",
  "TIMED_OUT",
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

type RunData = Parameters<RunOpsPrismaClient["taskRun"]["create"]>[0]["data"];

// The dedicated schema has no owning rows: synthetic organisation, project and environment ids.
async function createRecord(
  prisma: RunOpsPrismaClient,
  data: Partial<RunData> = {}
): Promise<TaskRun> {
  const id = `run_${randomBytes(10).toString("hex")}`;
  await prisma.taskRun.create({
    data: {
      id,
      friendlyId: `${id}_friendly`,
      engine: "V2",
      status: "COMPLETED_SUCCESSFULLY",
      taskIdentifier: "archive-task",
      payload: '{"hello":"world"}',
      traceId: `trace_${id}`,
      spanId: `span_${id}`,
      runtimeEnvironmentId: "env_archive",
      projectId: "proj_archive",
      organizationId: "org_archive",
      queue: "task/archive-task",
      completedAt: new Date(),
      ...data,
    } as RunData,
  });
  // Widened at the boundary: the run-ops client's row is today's run row.
  return (await prisma.taskRun.findUniqueOrThrow({ where: { id } })) as unknown as TaskRun;
}

// Lets a record name parents, a batch and an attempt without owning rows.
async function dropRunForeignKeys(prisma: RunOpsPrismaClient) {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "TaskRun" DROP CONSTRAINT "TaskRun_rootTaskRunId_fkey",
       DROP CONSTRAINT "TaskRun_parentTaskRunId_fkey",
       DROP CONSTRAINT "TaskRun_parentTaskRunAttemptId_fkey",
       DROP CONSTRAINT "TaskRun_batchId_fkey"`
  );
}

// Every nullable field set; Json fields nested, one an array and one a string.
function everyFieldData(): Partial<RunData> {
  const tricky = ['a,b "quoted" é', "plain"];
  const now = new Date();
  return {
    status: "COMPLETED_WITH_ERRORS",
    statusReason: "reason",
    idempotencyKey: "idem",
    idempotencyKeyExpiresAt: now,
    idempotencyKeyOptions: ["payload", { nested: true }],
    debounce: { key: "debounce", delay: { ms: 5 } },
    context: { a: { b: [1, 2, { c: "d" }] } },
    traceContext: { traceparent: { id: "00-abc" } },
    environmentType: "PRODUCTION",
    lockedQueueId: "queue_1",
    workerQueue: "worker-queue",
    region: "region-1",
    secondaryMasterQueue: "secondary",
    attemptNumber: 3,
    runTags: tricky,
    taskVersion: "20240101.1",
    sdkVersion: "4.0.0",
    cliVersion: "4.0.0",
    startedAt: now,
    executedAt: now,
    machinePreset: "small-1x",
    usageDurationMs: 1234,
    costInCents: 0.1 + 0.2,
    baseCostInCents: 0.5,
    lockedAt: now,
    lockedById: "task_1",
    lockedToVersionId: "worker_1",
    priorityMs: 10,
    concurrencyKey: "ck",
    gates: "a json string",
    delayUntil: now,
    queuedAt: now,
    ttl: "1h",
    expiredAt: now,
    maxAttempts: 5,
    lockedRetryConfig: { maxAttempts: { value: 5 } },
    oneTimeUseToken: "token",
    queueTimestamp: now,
    scheduleInstanceId: "sched_inst",
    scheduleId: "sched",
    bulkActionGroupIds: tricky,
    logsDeletedAt: now,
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
    metadata: '{"meta":1}',
    metadataVersion: 4,
    annotations: { source: { kind: "api" } },
    isWarmStart: true,
    output: '{"out":1}',
    error: { type: "BUILT_IN_ERROR", detail: { message: "boom" } },
    planType: "pro",
    maxDurationInSeconds: 60,
    realtimeStreamsVersion: "v2",
    realtimeStreams: tricky,
    streamBasinName: "basin",
  };
}

function makeWriter(connectionString: string, upsert: ArchiveSetUpsert = archiveStandInUpsert) {
  return new OutflowArchiveWriter({
    connectionString,
    poolSize: 4,
    writeTimeoutMs: 10_000,
    reclaimIdleMs: 60_000,
    upsert,
  });
}

async function archiveRowCount(prisma: RunOpsPrismaClient, runIds: string[]) {
  const rows = await prisma.$queryRawUnsafe<{ count: number }[]>(
    `SELECT count(*)::int AS count FROM "TaskRunArchive" WHERE "id" = ANY($1::text[])`,
    runIds
  );
  return rows[0]!.count;
}

function withApplicationName(uri: string, applicationName: string) {
  const url = new URL(uri);
  url.searchParams.set("application_name", applicationName);
  return url.toString();
}

describe("outflow archive copy", () => {
  // Catches: a column dropped, renamed or mangled between the run row and the archive row.
  heteroRunOpsPostgresTest(
    "copies each record field for field and computes deleteAt from completion",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      await dropRunForeignKeys(prisma17);

      const records: TaskRun[] = [];
      for (const status of FINAL_STATUSES) {
        records.push(await createRecord(prisma17, { status }));
      }
      const createdAt = new Date(Date.now() - 60_000);
      const bornTerminal = await createRecord(prisma17, {
        status: "SYSTEM_FAILURE",
        createdAt,
        completedAt: createdAt,
        startedAt: null,
        executedAt: null,
        attemptNumber: null,
        lockedAt: null,
      });
      const everyField = await createRecord(prisma17, everyFieldData());
      for (const [field, value] of Object.entries(everyField)) {
        expect(value, field).not.toBeNull();
      }
      const noOptional = await createRecord(prisma17, {
        status: "CANCELED",
        completedAt: null,
        organizationId: null,
        runTags: [],
      });
      const nullable = await prisma17.$queryRawUnsafe<{ column_name: keyof TaskRun }[]>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'TaskRun'
           AND is_nullable = 'YES' AND data_type <> 'ARRAY'`
      );
      for (const { column_name } of nullable) {
        expect(noOptional[column_name], column_name).toBeNull();
      }
      expect(noOptional.runTags).toEqual([]);
      expect(noOptional.bulkActionGroupIds).toEqual([]);
      expect(noOptional.realtimeStreams).toEqual([]);
      records.push(bornTerminal, everyField, noOptional);

      const copies: ArchiveCopyRecord[] = records.map((run, index) => ({
        run,
        changeSequence: BigInt(index + 7),
      }));
      const writer = makeWriter(uri17);
      try {
        const answer = await copyAndConfirm(writer, copies);
        expect(answer.kind).toBe("copied");
        if (answer.kind !== "copied") return;
        for (const { run, changeSequence } of copies) {
          expect(answer.runs.get(run.id)).toEqual({ kind: "confirmed", changeSequence });
          const archived = await readArchiveRow(prisma17, run.id);
          expect(archived?.run).toEqual(run);
          expect(archived?.changeSequence).toBe(changeSequence);
          const from = run.completedAt ?? run.createdAt;
          expect(archived?.deleteAt.getTime()).toBe(from.getTime() + 30 * DAY_MS);
        }
      } finally {
        await writer.close();
      }

      const columns = await prisma17.$queryRawUnsafe<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'TaskRunArchive'
           AND column_name NOT IN ('deleteAt', 'changeSequence')`
      );
      for (const run of records) {
        expect(Object.keys(toArchiveRow(run)).sort()).toEqual(
          columns.map((column) => column.column_name).sort()
        );
      }
    }
  );

  // Catches: the archive replacing at an equal or higher sequence, or moving deleteAt on replace.
  heteroRunOpsPostgresTest(
    "keeps the highest sequence and the first deleteAt",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const first = await createRecord(prisma17, { output: "first" });
      const second = {
        ...first,
        output: "second",
        completedAt: new Date(first.completedAt!.getTime() + DAY_MS),
      };
      const writer = makeWriter(uri17);
      try {
        await copyAndConfirm(writer, [{ run: first, changeSequence: 1n }]);
        const firstDeleteAt = (await readArchiveRow(prisma17, first.id))!.deleteAt;

        const answers = [];
        answers.push(await copyAndConfirm(writer, [{ run: second, changeSequence: 3n }]));
        let archived = await readArchiveRow(prisma17, first.id);
        expect(archived).toEqual({ run: second, changeSequence: 3n, deleteAt: firstDeleteAt });

        for (const [output, changeSequence] of [
          ["lower", 2n],
          ["equal", 3n],
        ] as const) {
          answers.push(
            await copyAndConfirm(writer, [{ run: { ...first, output }, changeSequence }])
          );
          archived = await readArchiveRow(prisma17, first.id);
          expect(archived).toEqual({ run: second, changeSequence: 3n, deleteAt: firstDeleteAt });
        }

        for (const answer of answers) {
          expect(answer).toEqual({
            kind: "copied",
            runs: new Map([[first.id, { kind: "confirmed", changeSequence: 3n }]]),
          });
        }
      } finally {
        await writer.close();
      }
    }
  );

  // Catches: a copy writing a row change the ClickHouse feed would take for a customer change.
  heteroRunOpsPostgresTest(
    "writes only inserts and sequence-raising updates",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const slot = `archive_test_${randomBytes(6).toString("hex")}`;
      await prisma17.$queryRawUnsafe(
        `SELECT slot_name FROM pg_create_logical_replication_slot($1, 'test_decoding')`,
        slot
      );
      try {
        // Every column set, so the old row's key lists every column: null columns are left out.
        await dropRunForeignKeys(prisma17);
        const a = await createRecord(prisma17, everyFieldData());
        const b = await createRecord(prisma17);
        const writer = makeWriter(uri17);
        try {
          await writer.write([
            { row: toArchiveRow(a), changeSequence: 1n },
            { row: toArchiveRow(b), changeSequence: 1n },
          ]);
          for (const changeSequence of [2n, 2n, 1n]) {
            await writer.write([
              { row: toArchiveRow({ ...a, output: `at ${changeSequence}` }), changeSequence },
            ]);
          }
        } finally {
          await writer.close();
        }
        await prisma17.$executeRawUnsafe(
          `UPDATE "TaskRunArchive" SET "runTags" = ARRAY['customer-tag'] WHERE "id" = $1`,
          a.id
        );

        const changes = (
          await prisma17.$queryRawUnsafe<{ data: string }[]>(
            `SELECT data FROM pg_logical_slot_peek_changes($1, NULL, NULL)`,
            slot
          )
        )
          .map((change) => change.data)
          .filter((data) => data.startsWith(`table public."TaskRunArchive_`));
        const kinds = changes.map((data) => /^table [^:]+: (\w+):/.exec(data)?.[1]);
        expect(kinds).toEqual(["INSERT", "INSERT", "UPDATE", "UPDATE"]);

        const sequenceOf = (part: string) => /"changeSequence"\[bigint\]:(\d+)/.exec(part)?.[1];
        const [oldKey1, newTuple1] = changes[2]!.split(" new-tuple: ");
        expect([sequenceOf(oldKey1!), sequenceOf(newTuple1!)]).toEqual(["1", "2"]);
        const [oldKey2, newTuple2] = changes[3]!.split(" new-tuple: ");
        expect([sequenceOf(oldKey2!), sequenceOf(newTuple2!)]).toEqual(["2", "2"]);

        const columns = await prisma17.$queryRawUnsafe<{ name: string }[]>(
          `SELECT quote_ident(column_name) AS name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'TaskRunArchive'`
        );
        expect(columns.length).toBe(Object.keys(toArchiveRow(a)).length + 2);
        for (const { name } of columns) {
          expect(oldKey2, name).toContain(` ${name}[`);
        }
      } finally {
        await prisma17.$queryRawUnsafe(`SELECT pg_drop_replication_slot($1)::text`, slot);
      }
    }
  );

  // Catches: a refused row failing its set, or a failed call mistaken for a refusal or committed.
  heteroRunOpsPostgresTest(
    "tells a refused row from a failed call",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const writer = makeWriter(uri17);
      try {
        const planted = await createRecord(prisma17, {
          taskIdentifier: ARCHIVE_STAND_IN_REFUSED_TASK,
        });
        const others = [await createRecord(prisma17), await createRecord(prisma17)];
        const refused = await copyAndConfirm(
          writer,
          [others[0]!, planted, others[1]!].map((run) => ({ run, changeSequence: 4n }))
        );
        expect(refused.kind).toBe("copied");
        if (refused.kind !== "copied") return;
        for (const other of others) {
          expect(refused.runs.get(other.id)).toEqual({ kind: "confirmed", changeSequence: 4n });
        }
        const plantedAnswer = refused.runs.get(planted.id);
        expect(plantedAnswer?.kind).toBe("refused");
        expect(plantedAnswer?.kind === "refused" && plantedAnswer.reason).toMatch(/^23514/);
        expect(await archiveRowCount(prisma17, [planted.id])).toBe(0);

        const badStatus = await createRecord(prisma17);
        const moreOthers = [await createRecord(prisma17), await createRecord(prisma17)];
        const invalid = await copyAndConfirm(writer, [
          { run: moreOthers[0]!, changeSequence: 1n },
          {
            run: { ...badStatus, status: "NOT_A_STATUS" as TaskRun["status"] },
            changeSequence: 1n,
          },
          { run: moreOthers[1]!, changeSequence: 1n },
        ]);
        expect(invalid.kind).toBe("copied");
        if (invalid.kind !== "copied") return;
        for (const other of moreOthers) {
          expect(invalid.runs.get(other.id)).toEqual({ kind: "confirmed", changeSequence: 1n });
        }
        const badAnswer = invalid.runs.get(badStatus.id);
        expect(badAnswer?.kind === "refused" && badAnswer.reason).toMatch(/^22P02/);
      } finally {
        await writer.close();
      }

      const throwing = makeWriter(uri17, async (session, inputs) => {
        await archiveStandInUpsert(session, inputs);
        throw new Error("upsert failed after writing");
      });
      const lower = makeWriter(uri17, async (session, inputs) => {
        const answers = await archiveStandInUpsert(session, inputs);
        for (const [runId, answer] of answers) {
          if (answer.kind === "held") {
            answers.set(runId, { kind: "held", changeSequence: answer.changeSequence - 1n });
          }
        }
        return answers;
      });
      const missing = makeWriter(uri17, async (session, inputs) => {
        const answers = await archiveStandInUpsert(session, inputs);
        answers.delete(inputs[0]!.row.id);
        return answers;
      });
      const extra = makeWriter(uri17, async (session, inputs) => {
        const answers = await archiveStandInUpsert(session, inputs);
        answers.set("run_not_sent", { kind: "held", changeSequence: 1n });
        return answers;
      });
      try {
        const runs = [await createRecord(prisma17), await createRecord(prisma17)];
        const failed = await copyAndConfirm(
          throwing,
          runs.map((run) => ({ run, changeSequence: 1n }))
        );
        expect(failed.kind).toBe("failed");
        expect(
          await archiveRowCount(
            prisma17,
            runs.map((run) => run.id)
          )
        ).toBe(0);

        const behind = await copyAndConfirm(lower, [{ run: runs[0]!, changeSequence: 5n }]);
        expect(behind).toEqual({
          kind: "copied",
          runs: new Map([[runs[0]!.id, { kind: "behind", changeSequence: 4n }]]),
        });

        const unanswered = [await createRecord(prisma17), await createRecord(prisma17)];
        const partial = await copyAndConfirm(
          missing,
          unanswered.map((run) => ({ run, changeSequence: 1n }))
        );
        expect(partial.kind).toBe("failed");
        expect(
          await archiveRowCount(
            prisma17,
            unanswered.map((run) => run.id)
          )
        ).toBe(0);

        const overAnswered = [await createRecord(prisma17), await createRecord(prisma17)];
        const surplus = await copyAndConfirm(
          extra,
          overAnswered.map((run) => ({ run, changeSequence: 1n }))
        );
        expect(surplus.kind).toBe("failed");
        expect(
          await archiveRowCount(
            prisma17,
            overAnswered.map((run) => run.id)
          )
        ).toBe(0);
      } finally {
        await Promise.all([throwing.close(), lower.close(), missing.close(), extra.close()]);
      }

      const run = await createRecord(prisma17);
      await prisma17.$executeRawUnsafe(`DROP TABLE "TaskRunArchive"`);
      const afterDrop = makeWriter(uri17);
      try {
        const error = await afterDrop.write([{ row: toArchiveRow(run), changeSequence: 1n }]).then(
          () => undefined,
          (error: unknown) => error
        );
        expect(error).toMatchObject({ code: expect.stringMatching(/^42(P01|704)$/) });
      } finally {
        await afterDrop.close();
      }
    }
  );

  // Catches: the writer connecting before it has work, keeping a transaction open after a call,
  // writing after close, or letting an idle connection's error end the process.
  heteroRunOpsPostgresTest(
    "opens no connection before work and none after close",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const applicationName = `outflow_${randomBytes(6).toString("hex")}`;
      const sessions = () =>
        prisma17.$queryRawUnsafe<{ open: boolean }[]>(
          `SELECT xact_start IS NOT NULL AS open FROM pg_stat_activity WHERE application_name = $1`,
          applicationName
        );

      const writer = makeWriter(withApplicationName(uri17, applicationName));
      expect(await sessions()).toEqual([]);
      expect(await writer.write([])).toEqual(new Map());
      expect(await copyAndConfirm(writer, [])).toEqual({ kind: "copied", runs: new Map() });
      expect(await sessions()).toEqual([]);

      const run = await createRecord(prisma17);
      await copyAndConfirm(writer, [{ run, changeSequence: 1n }]);
      const afterCall = await sessions();
      expect(afterCall.length).toBeGreaterThan(0);
      expect(afterCall.every((session) => !session.open)).toBe(true);

      await writer.close();
      const deadline = Date.now() + 5_000;
      let remaining = await sessions();
      while (remaining.length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        remaining = await sessions();
      }
      expect(remaining).toEqual([]);
      await expect(writer.write([])).rejects.toThrow();
      await expect(
        writer.write([{ row: toArchiveRow(run), changeSequence: 2n }])
      ).rejects.toThrow();

      // An idle pooled connection that the server ends is logged, not raised as an uncaught error.
      const idleName = `outflow_idle_${randomBytes(6).toString("hex")}`;
      const logged: string[] = [];
      const idleWriter = new OutflowArchiveWriter({
        connectionString: withApplicationName(uri17, idleName),
        poolSize: 1,
        writeTimeoutMs: 10_000,
        reclaimIdleMs: 60_000,
        upsert: archiveStandInUpsert,
        logger: new (class extends Logger {
          override error(message: string) {
            logged.push(message);
          }
        })("OutflowArchiveWriterTest", "error"),
      });
      try {
        await idleWriter.write([{ row: toArchiveRow(run), changeSequence: 3n }]);
        await prisma17.$queryRawUnsafe(
          `SELECT pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE application_name = $1`,
          idleName
        );
        const loggedBy = Date.now() + 5_000;
        while (logged.length === 0 && Date.now() < loggedBy) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(logged).toEqual(["Outflow archive idle connection failed"]);
      } finally {
        await idleWriter.close();
      }

      expect(
        () =>
          new OutflowArchiveWriter({
            connectionString: uri17,
            poolSize: 1,
            writeTimeoutMs: 1_000,
            reclaimIdleMs: 1_000,
            upsert: archiveStandInUpsert,
          })
      ).toThrow();
    }
  );

  // Catches: a connection the pool hands over after the call has failed being used or kept.
  heteroRunOpsPostgresTest(
    "returns a connection handed over after the write timeout unused",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const applicationName = `outflow_late_${randomBytes(6).toString("hex")}`;
      // A write timeout of 0 leaves the pool without a connect timeout, so the call fails before the
      // new connection is ready and the pool hands it over afterwards.
      const writer = new OutflowArchiveWriter({
        connectionString: withApplicationName(uri17, applicationName),
        poolSize: 1,
        writeTimeoutMs: 0,
        reclaimIdleMs: 60_000,
        upsert: archiveStandInUpsert,
      });
      try {
        const run = await createRecord(prisma17);
        await expect(
          writer.write([{ row: toArchiveRow(run), changeSequence: 1n }])
        ).rejects.toThrow();
        let sessions = 0;
        let open = 0;
        const until = Date.now() + 1_500;
        while (Date.now() < until) {
          const rows = await prisma17.$queryRawUnsafe<{ open: boolean }[]>(
            `SELECT xact_start IS NOT NULL AS open FROM pg_stat_activity WHERE application_name = $1`,
            applicationName
          );
          sessions = Math.max(sessions, rows.length);
          open = Math.max(open, rows.filter((row) => row.open).length);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(sessions).toBe(1);
        expect(open).toBe(0);
        expect(await readArchiveRow(prisma17, run.id)).toBeUndefined();
      } finally {
        await Promise.race([writer.close(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
      }
    }
  );

  // Catches: a call with no time left setting both timeouts to 0 (off) and committing anyway.
  heteroRunOpsPostgresTest(
    "rejects a call with no time left before setting its timeouts",
    async ({ uri17, prisma17 }) => {
      await createArchiveStandIn(uri17);
      const writer = makeWriter(uri17);
      const run = await createRecord(prisma17);
      // Only the clock is faked: moving it by the whole write timeout while BEGIN is in flight
      // leaves exactly 0 ms.
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        const pending = writer.write([{ row: toArchiveRow(run), changeSequence: 1n }]);
        vi.advanceTimersByTime(10_000);
        await expect(pending).rejects.toThrow(/before the upsert/);
        expect(await readArchiveRow(prisma17, run.id)).toBeUndefined();
      } finally {
        vi.useRealTimers();
        await writer.close();
      }
    }
  );

  // Catches: a ping that fails while the archive answers, or that waits past the write timeout while
  // it does not.
  heteroRunOpsPostgresTest(
    "answers a ping while the archive is up and rejects within the write timeout while it is down",
    async ({ uri17 }) => {
      const proxy = await startArchiveProxy(uri17);
      const writer = new OutflowArchiveWriter({
        connectionString: proxy.connectionString,
        poolSize: 1,
        writeTimeoutMs: 300,
        reclaimIdleMs: 60_000,
        upsert: archiveStandInUpsert,
      });
      try {
        await writer.ping();
        proxy.setUp(false);
        // The first ping may take the pooled connection the outage ended; the second opens a new
        // one that gets no answer.
        for (let i = 0; i < 2; i++) {
          const started = performance.now();
          await expect(writer.ping()).rejects.toThrow();
          expect(performance.now() - started).toBeLessThan(300 + 200);
        }
        proxy.setUp(true);
        await writer.ping();
        expect(proxy.accepts.some((accept) => !accept.up)).toBe(true);
      } finally {
        await writer.close();
        await proxy.close();
      }
    }
  );

  // Catches: a ping that waits on a connection that stops answering after it was established, which
  // only the ping's own deadline ends (the pool's connect timeout covers connecting only).
  heteroRunOpsPostgresTest(
    "rejects a ping within the write timeout when an established connection goes silent",
    async ({ uri17 }) => {
      const proxy = await startArchiveProxy(uri17);
      const writer = new OutflowArchiveWriter({
        connectionString: proxy.connectionString,
        poolSize: 1,
        writeTimeoutMs: 300,
        reclaimIdleMs: 60_000,
        upsert: archiveStandInUpsert,
      });
      try {
        // The pool keeps this connection, and the next ping is sent on it.
        await writer.ping();
        proxy.setSilent(true);
        const outcome = await Promise.race([
          writer.ping().then(
            () => "answered",
            () => "rejected"
          ),
          new Promise((resolve) => setTimeout(() => resolve("pending"), 300 + 200)),
        ]);
        expect(outcome).toBe("rejected");
        expect(proxy.accepts).toHaveLength(1);
        proxy.setSilent(false);
        await writer.ping();
      } finally {
        // The proxy first: a ping still waiting holds its connection, and closing the pool waits for it.
        await proxy.close();
        await writer.close();
      }
    }
  );

  // Catches: a ping that answers on a session that cannot write, so a failing worker resumes claims
  // while every upsert is still rejected.
  heteroRunOpsPostgresTest(
    "rejects a ping on a read-only session and answers once the archive is writable",
    async ({ uri17 }) => {
      const role = await createArchiveRole(uri17);
      await role.setReadOnly(true);
      const writer = new OutflowArchiveWriter({
        connectionString: role.connectionString,
        poolSize: 1,
        writeTimeoutMs: 10_000,
        reclaimIdleMs: 60_000,
        upsert: archiveStandInUpsert,
      });
      try {
        await expect(writer.ping()).rejects.toThrow(/read-only/);
        // The rejected ping destroyed its session, so the next opens one in the new mode.
        await role.setReadOnly(false);
        await writer.ping();
      } finally {
        await writer.close();
        await role.drop();
      }
    }
  );
});
