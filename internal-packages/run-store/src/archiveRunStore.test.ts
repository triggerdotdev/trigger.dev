import { runArchivePostgresTest } from "@internal/testcontainers";
import { RunArchivePrismaClient } from "@internal/run-archive-database";
import { isInfrastructureError, Prisma } from "@trigger.dev/database";
import { describe, expect, test } from "vitest";
import {
  ARCHIVE_SUPPORTED_OPERATIONS,
  ArchiveOperationNotSupportedError,
  ArchiveRunStore,
} from "./archiveRunStore.js";
import { RUN_STORE_METHOD_NAMES } from "./runStoreMethodNames.js";

describe("archive store answers for a completed run as the run-ops store does", () => {
  const ORG = "org_done";
  const PROJECT = "proj_done";
  const ENV = "env_done";
  const OTHER_ENV = "env_elsewhere";
  const PARENT = "done_parent";
  const RUN = "done_run";
  // Its id, public id and span id sort before the completed run's, and it is inserted first, so an
  // unordered read answers it first whatever index or heap order the plan takes.
  const SIBLING = "done_a_sibling";
  const OTHER_TASK_RUN = "done_other_task";
  const OTHER_ENV_RUN = "done_other_env";
  const MISSING = "done_missing";
  const BATCH = "done_batch";
  const KEY = "idem_done";
  const CREATED_AT = new Date("2024-03-01T10:00:00.000Z");
  const COMPLETED_AT = new Date("2024-03-01T10:05:00.000Z");
  const KEY_EXPIRES_AT = new Date("2024-03-02T10:00:00.000Z");
  const METADATA_AT = new Date("2024-03-01T11:00:00.000Z");
  const SEEDED = [PARENT, RUN, SIBLING, OTHER_TASK_RUN, OTHER_ENV_RUN];
  // The completed run is kept 30 days past its completion; every other run a day less, so the
  // sibling sits in the earlier partition and an unordered read across partitions answers it first.
  const RUN_DELETE_AT = new Date("2024-03-31T10:05:00.000Z");
  const OTHER_DELETE_AT = new Date("2024-03-30T10:05:00.000Z");

  // A narrowed projection that leaves out `id`, and what it answers for each run.
  const NARROW = { friendlyId: true, status: true, spanId: true, completedAt: true } as const;
  const NARROW_RUN = {
    friendlyId: "run_done_run",
    status: "COMPLETED_WITH_ERRORS",
    spanId: "span_done_run",
    completedAt: COMPLETED_AT,
  };
  const NARROW_SIBLING = {
    friendlyId: "run_done_a_sibling",
    status: "COMPLETED_SUCCESSFULLY",
    spanId: "span_done_a_sibling",
    completedAt: COMPLETED_AT,
  };

  type Row = Record<string, unknown> | null;
  type Rows = Record<string, Row>;
  type Outcome = { value: unknown } | { error: unknown };
  type AnswerCase = {
    name: string;
    act: (store: ArchiveRunStore) => Promise<unknown>;
    answer: (outcome: Outcome, before: Rows, after: Rows) => void;
    // The completed run's columns the change writes, with their new values. Omitted: no row changes.
    writes?: Record<string, unknown>;
  };

  // The archive has no foreign key, so no batch row. The other environment's run shares the key and
  // task, so only the environment keeps a clear off it.
  async function seedCompletedRuns(prisma: RunArchivePrismaClient) {
    // Two day partitions of this test database, made by hand; the form of a production partition is the upsert's.
    for (const [day, from, to] of [
      ["20240330", "2024-03-30", "2024-03-31"],
      ["20240331", "2024-03-31", "2024-04-01"],
    ]) {
      await prisma.$executeRawUnsafe(
        `CREATE TABLE "public"."TaskRunArchive_${day}" PARTITION OF "public"."TaskRunArchive" FOR VALUES FROM ('${from}') TO ('${to}')`
      );
    }
    const common = {
      engine: "V2",
      runtimeEnvironmentId: ENV,
      environmentType: "DEVELOPMENT",
      organizationId: ORG,
      projectId: PROJECT,
      payload: "{}",
      payloadType: "application/json",
      traceContext: {},
      traceId: "trace_done",
      queue: "task/done-task",
      isTest: false,
      taskEventStore: "taskEvent",
      depth: 1,
      completedAt: COMPLETED_AT,
      changeSequence: 1n,
      deleteAt: OTHER_DELETE_AT,
    } as const;
    await prisma.taskRun.create({
      data: {
        ...common,
        id: PARENT,
        friendlyId: "run_done_parent",
        status: "COMPLETED_SUCCESSFULLY",
        taskIdentifier: "parent-task",
        queue: "task/parent-task",
        spanId: "span_done_parent",
        depth: 0,
        createdAt: new Date("2024-03-01T09:59:59.000Z"),
      },
    });
    await prisma.taskRun.create({
      data: {
        ...common,
        id: SIBLING,
        friendlyId: "run_done_a_sibling",
        status: "COMPLETED_SUCCESSFULLY",
        taskIdentifier: "done-task",
        createdAt: new Date("2024-03-01T10:00:01.000Z"),
        parentTaskRunId: PARENT,
        batchId: BATCH,
        spanId: "span_done_a_sibling",
        parentSpanId: "span_done_parent",
      },
    });
    await prisma.taskRun.create({
      data: {
        ...common,
        id: OTHER_TASK_RUN,
        friendlyId: "run_done_other_task",
        status: "COMPLETED_SUCCESSFULLY",
        taskIdentifier: "other-task",
        queue: "task/other-task",
        createdAt: new Date("2024-03-01T10:00:02.000Z"),
        idempotencyKey: KEY,
        spanId: "span_done_other_task",
        depth: 0,
      },
    });
    await prisma.taskRun.create({
      data: {
        ...common,
        id: OTHER_ENV_RUN,
        friendlyId: "run_done_other_env",
        status: "COMPLETED_SUCCESSFULLY",
        runtimeEnvironmentId: OTHER_ENV,
        taskIdentifier: "done-task",
        createdAt: new Date("2024-03-01T10:00:03.000Z"),
        idempotencyKey: KEY,
        spanId: "span_done_other_env",
        depth: 0,
      },
    });
    // The completed run goes in last, out of createdAt order.
    await prisma.taskRun.create({
      data: {
        ...common,
        id: RUN,
        friendlyId: "run_done_run",
        status: "COMPLETED_WITH_ERRORS",
        taskIdentifier: "done-task",
        createdAt: CREATED_AT,
        idempotencyKey: KEY,
        idempotencyKeyExpiresAt: KEY_EXPIRES_AT,
        parentTaskRunId: PARENT,
        rootTaskRunId: PARENT,
        batchId: BATCH,
        spanId: "span_done_run",
        parentSpanId: "span_done_parent",
        runTags: ["a"],
        bulkActionGroupIds: ["bulk_1"],
        metadata: '{"k":1}',
        metadataVersion: 1,
        deleteAt: RUN_DELETE_AT,
      },
    });
  }

  async function readRows(prisma: RunArchivePrismaClient): Promise<Rows> {
    const rows: Rows = {};
    for (const id of SEEDED) {
      rows[id] = await prisma.taskRun.findUnique({ where: { id } });
    }
    return rows;
  }

  function valueOf(outcome: Outcome): unknown {
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  }

  function expectP2025(outcome: Outcome) {
    expect(outcome).toHaveProperty("error");
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((error as Prisma.PrismaClientKnownRequestError).code).toBe("P2025");
  }

  const singleLookups = [
    { by: "id", where: { id: RUN }, missing: { id: MISSING } },
    {
      by: "public id",
      where: { friendlyId: "run_done_run", runtimeEnvironmentId: ENV },
      missing: { friendlyId: "run_done_missing", runtimeEnvironmentId: ENV },
    },
    {
      by: "span id",
      where: { runtimeEnvironmentId: ENV, spanId: "span_done_run" },
      missing: { runtimeEnvironmentId: ENV, spanId: "span_done_missing" },
    },
  ];
  const singleReads = [
    {
      method: "findRun",
      whole: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) => s.findRun(where),
      narrow: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) =>
        s.findRun(where, { select: NARROW }),
      missingAnswer: (outcome: Outcome) => expect(valueOf(outcome)).toBeNull(),
    },
    {
      method: "findRunOrThrow",
      whole: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) => s.findRunOrThrow(where),
      narrow: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) =>
        s.findRunOrThrow(where, { select: NARROW }),
      missingAnswer: expectP2025,
    },
    {
      method: "findRunOnPrimary",
      whole: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) => s.findRunOnPrimary(where),
      narrow: (s: ArchiveRunStore, where: Prisma.TaskRunWhereInput) =>
        s.findRunOnPrimary(where, { select: NARROW }),
      missingAnswer: (outcome: Outcome) => expect(valueOf(outcome)).toBeNull(),
    },
  ];
  const listLookups: Array<{
    by: string;
    where: Prisma.TaskRunWhereInput;
    take?: number;
    missing?: Prisma.TaskRunWhereInput;
  }> = [
    {
      by: "id set",
      where: { id: { in: [RUN, SIBLING] } },
      missing: { id: { in: [MISSING] } },
    },
    {
      by: "public id set",
      where: { friendlyId: { in: ["run_done_run", "run_done_a_sibling"] } },
      missing: { friendlyId: { in: ["run_done_missing"] } },
    },
    {
      by: "parent span id",
      where: { runtimeEnvironmentId: ENV, parentSpanId: "span_done_parent" },
      take: 50,
      missing: { runtimeEnvironmentId: ENV, parentSpanId: "span_done_missing" },
    },
    { by: "parent id", where: { parentTaskRunId: PARENT } },
    { by: "batch", where: { runtimeEnvironmentId: ENV, batchId: BATCH } },
  ];
  const metadataWrite = () => ({
    metadata: '{"k":2}',
    metadataType: "application/super+json",
    metadataVersion: { increment: 1 },
    updatedAt: METADATA_AT,
  });
  const metadataWritten = {
    metadata: '{"k":2}',
    metadataType: "application/super+json",
    metadataVersion: 2,
    updatedAt: METADATA_AT,
  };

  const cases: AnswerCase[] = [
    // Catches: a single-row read by id, public id or span id that answers other than base.
    ...singleReads.flatMap((read) =>
      singleLookups.flatMap((lookup): AnswerCase[] => [
        {
          name: `${read.method} by ${lookup.by}: the whole row`,
          act: (s) => read.whole(s, lookup.where),
          answer: (outcome, before) => expect(valueOf(outcome)).toEqual(before[RUN]),
        },
        {
          name: `${read.method} by ${lookup.by}: a narrowed select and id`,
          act: (s) => read.narrow(s, lookup.where),
          answer: (outcome) => expect(valueOf(outcome)).toEqual({ id: RUN, ...NARROW_RUN }),
        },
        {
          name: `${read.method} by ${lookup.by}: no row`,
          act: (s) => read.whole(s, lookup.missing),
          answer: read.missingAnswer,
        },
      ])
    ),
    // Catches: a list read by id set, public id set, parent span, parent or batch that answers other than base.
    ...listLookups.flatMap((lookup): AnswerCase[] => [
      {
        name: `findRuns by ${lookup.by}: whole rows`,
        act: (s) =>
          s.findRuns({ where: lookup.where, orderBy: { createdAt: "asc" }, take: lookup.take }),
        answer: (outcome, before) =>
          expect(valueOf(outcome)).toEqual([before[RUN], before[SIBLING]]),
      },
      {
        name: `findRuns by ${lookup.by}: a narrowed select and id`,
        act: (s) =>
          s.findRuns({
            where: lookup.where,
            select: NARROW,
            orderBy: { createdAt: "asc" },
            take: lookup.take,
          }),
        answer: (outcome) =>
          expect(valueOf(outcome)).toEqual([
            { id: RUN, ...NARROW_RUN },
            { id: SIBLING, ...NARROW_SIBLING },
          ]),
      },
      ...(lookup.missing
        ? [
            {
              name: `findRuns by ${lookup.by}: no row`,
              act: (s: ArchiveRunStore) =>
                s.findRuns({
                  where: lookup.missing!,
                  orderBy: { createdAt: "asc" },
                  take: lookup.take,
                }),
              answer: (outcome: Outcome) => expect(valueOf(outcome)).toEqual([]),
            },
          ]
        : []),
    ]),
    // Catches: findRunsByIds keying, dropping or leaking an unselected id differently from base.
    {
      name: "findRunsByIds over both ids and one no row has: whole rows",
      act: (s) => s.findRunsByIds([RUN, SIBLING, MISSING]),
      answer: (outcome, before) =>
        expect(valueOf(outcome)).toEqual(
          new Map([
            [RUN, before[RUN]],
            [SIBLING, before[SIBLING]],
          ])
        ),
    },
    {
      name: "findRunsByIds over both ids and one no row has: only the selected fields",
      act: (s) => s.findRunsByIds([RUN, SIBLING, MISSING], { select: NARROW }),
      answer: (outcome) =>
        expect(valueOf(outcome)).toEqual(
          new Map<string, unknown>([
            [RUN, NARROW_RUN],
            [SIBLING, NARROW_SIBLING],
          ])
        ),
    },
    {
      name: "findRunsByIds over an id no row has: an empty map",
      act: (s) => s.findRunsByIds([MISSING]),
      answer: (outcome) => expect(valueOf(outcome)).toEqual(new Map()),
    },
    // Catches: a tag push that escapes its environment, or answers other than base.
    {
      name: "pushTags: appends and answers the new updatedAt",
      act: (s) => s.pushTags(RUN, ["b", "c"], { runtimeEnvironmentId: ENV }),
      answer: (outcome, _before, after) =>
        expect(valueOf(outcome)).toEqual({ updatedAt: after[RUN]!.updatedAt }),
      writes: { runTags: ["a", "b", "c"] },
    },
    {
      name: "pushTags with another environment: P2025",
      act: (s) => s.pushTags(RUN, ["b", "c"], { runtimeEnvironmentId: OTHER_ENV }),
      answer: expectP2025,
    },
    {
      name: "pushTags on an id no row has: P2025",
      act: (s) => s.pushTags(MISSING, ["b", "c"], { runtimeEnvironmentId: ENV }),
      answer: expectP2025,
    },
    // Catches: a bulk-action membership write that answers or writes other than base.
    {
      name: "recordBulkActionMembership: appends the bulk action",
      act: (s) => s.recordBulkActionMembership(RUN, "bulk_2"),
      answer: (outcome) => expect(valueOf(outcome)).toBeUndefined(),
      writes: { bulkActionGroupIds: ["bulk_1", "bulk_2"] },
    },
    {
      name: "recordBulkActionMembership on an id no row has: P2025",
      act: (s) => s.recordBulkActionMembership(MISSING, "bulk_2"),
      answer: expectP2025,
    },
    // Catches: a metadata write that ignores its expected version, or answers other than base.
    {
      name: "updateMetadata with the stored version: count 1",
      act: (s) => s.updateMetadata(RUN, metadataWrite(), { expectedMetadataVersion: 1 }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 1 }),
      writes: metadataWritten,
    },
    {
      name: "updateMetadata with another version: count 0",
      act: (s) => s.updateMetadata(RUN, metadataWrite(), { expectedMetadataVersion: 7 }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 0 }),
    },
    {
      name: "updateMetadata with a version, on an id no row has: count 0",
      act: (s) => s.updateMetadata(MISSING, metadataWrite(), { expectedMetadataVersion: 1 }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 0 }),
    },
    {
      name: "updateMetadata with no version: count 1",
      act: (s) => s.updateMetadata(RUN, metadataWrite(), {}),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 1 }),
      writes: metadataWritten,
    },
    {
      name: "updateMetadata with no version, on an id no row has: P2025",
      act: (s) => s.updateMetadata(MISSING, metadataWrite(), {}),
      answer: expectP2025,
    },
    // Catches: an idempotency-key clear that matches or clears other than base.
    {
      name: "clearIdempotencyKey byId with the run's key: count 1, both columns cleared",
      act: (s) => s.clearIdempotencyKey({ byId: { runId: RUN, idempotencyKey: KEY } }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 1 }),
      writes: { idempotencyKey: null, idempotencyKeyExpiresAt: null },
    },
    {
      name: "clearIdempotencyKey byId with another key: count 0",
      act: (s) => s.clearIdempotencyKey({ byId: { runId: RUN, idempotencyKey: "idem_other" } }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 0 }),
    },
    {
      name: "clearIdempotencyKey byId on an id no row has: count 0",
      act: (s) => s.clearIdempotencyKey({ byId: { runId: MISSING, idempotencyKey: KEY } }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 0 }),
    },
    {
      name: "clearIdempotencyKey byPredicate: count 1, the other task's and environment's runs untouched",
      act: (s) =>
        s.clearIdempotencyKey({
          byPredicate: {
            idempotencyKey: KEY,
            taskIdentifier: "done-task",
            runtimeEnvironmentId: ENV,
          },
        }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 1 }),
      writes: { idempotencyKey: null, idempotencyKeyExpiresAt: null },
    },
    {
      name: "clearIdempotencyKey byFriendlyIds: count 1, the expiry kept",
      act: (s) => s.clearIdempotencyKey({ byFriendlyIds: ["run_done_run", "run_done_missing"] }),
      answer: (outcome) => expect(valueOf(outcome)).toEqual({ count: 1 }),
      writes: { idempotencyKey: null },
    },
    // Catches: the archive's own columns dropped or refused on a primary read by id.
    {
      name: "findRunOnPrimary by id: the archive's deleteAt and changeSequence",
      act: (s) =>
        s.findRunOnPrimary(
          { id: RUN },
          // The run model's select type does not name the archive's own columns.
          { select: { deleteAt: true, changeSequence: true } as Prisma.TaskRunSelect }
        ),
      answer: (outcome) =>
        expect(valueOf(outcome)).toEqual({ id: RUN, deleteAt: RUN_DELETE_AT, changeSequence: 1n }),
    },
  ];

  for (const c of cases) {
    // Catches: the archive store answering a completed run's read or change, or writing its row, other than the run-ops store does.
    runArchivePostgresTest(c.name, async ({ archiveUri }) => {
      const seed = new RunArchivePrismaClient({ datasources: { db: { url: archiveUri } } });
      const client = new RunArchivePrismaClient({ datasources: { db: { url: archiveUri } } });
      try {
        await seedCompletedRuns(seed);
        const store = new ArchiveRunStore({ writer: client as never, replica: client as never });
        const before = await readRows(seed);
        const outcome: Outcome = await c.act(store).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        const after = await readRows(seed);
        c.answer(outcome, before, after);
        for (const id of SEEDED) {
          if (id === RUN && c.writes) {
            expect(after[RUN]).toEqual({
              ...before[RUN],
              updatedAt: after[RUN]!.updatedAt,
              ...c.writes,
            });
          } else {
            expect(after[id]).toEqual(before[id]);
          }
        }
      } finally {
        await seed.$disconnect();
        await client.$disconnect();
      }
    });
  }
});

// A client that records every property read, as "<label>.<property>", and throws on any call.
function recordingClient(label: string, reads: string[]): object {
  return new Proxy(
    {},
    {
      get(_target, property) {
        reads.push(`${label}.${String(property)}`);
        return () => {
          throw new Error(`${label}.${String(property)} was called`);
        };
      },
    }
  );
}

// The store over two recording clients, with the reads its construction made cleared.
function recordedStore() {
  const reads: string[] = [];
  const store = new ArchiveRunStore({
    writer: recordingClient("writer", reads) as never,
    replica: recordingClient("replica", reads) as never,
  });
  reads.length = 0;
  return { store, reads };
}

async function rejection(result: unknown): Promise<ArchiveOperationNotSupportedError> {
  expect(result).toBeInstanceOf(Promise);
  const error = await (result as Promise<unknown>).then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ArchiveOperationNotSupportedError);
  return error as ArchiveOperationNotSupportedError;
}

describe("archive store rejects every operation it does not serve", () => {
  const supported: readonly string[] = ARCHIVE_SUPPORTED_OPERATIONS;
  const rejected = RUN_STORE_METHOD_NAMES.filter((name) => !supported.includes(name));
  const synchronous = ["getWaitpointKeyScope", "getWaitpointKeyScopes"];

  // Catches: an operation added to or dropped from the served set.
  test("the served set is the five reads and the four changes", () => {
    expect([...ARCHIVE_SUPPORTED_OPERATIONS].sort()).toEqual(
      [
        "findRun",
        "findRunOrThrow",
        "findRunOnPrimary",
        "findRuns",
        "findRunsByIds",
        "pushTags",
        "recordBulkActionMembership",
        "clearIdempotencyKey",
        "updateMetadata",
      ].sort()
    );
    expect(rejected.length).toBe(RUN_STORE_METHOD_NAMES.length - supported.length);
  });

  // Catches: primaryReadClient refused, or answering a client other than the writer.
  test("primaryReadClient answers the writer", () => {
    const { store, reads } = recordedStore();
    const client = store.primaryReadClient as unknown as Record<string, unknown>;
    expect(client).toBeDefined();
    void client.taskRun;
    expect(reads).toEqual(["writer.taskRun"]);
  });

  for (const name of rejected) {
    // Catches: an operation the store does not serve that forwards, touches a client, or fails in the wrong form.
    test(`${name} rejects with the error and touches no client`, async () => {
      const { store, reads } = recordedStore();
      const member = (store as unknown as Record<string, () => unknown>)[name];
      let error: ArchiveOperationNotSupportedError;
      if (synchronous.includes(name)) {
        let thrown: unknown;
        try {
          member.call(store);
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(ArchiveOperationNotSupportedError);
        error = thrown as ArchiveOperationNotSupportedError;
      } else {
        let result: unknown;
        expect(() => {
          result = member.call(store);
        }).not.toThrow();
        error = await rejection(result);
      }
      expect(error.name).toBe("ArchiveOperationNotSupportedError");
      expect(error.operation).toBe(name);
      expect(error.relation).toBeUndefined();
      expect(reads).toEqual([]);
    });
  }
});

describe("archive store rejects a read of a related record", () => {
  // Today's relation fields of the run model, and the relation count.
  const relations = [
    "runtimeEnvironment",
    "project",
    "attempts",
    "checkpoints",
    "lockedBy",
    "lockedToVersion",
    "associatedWaitpoint",
    "blockedByWaitpoints",
    "connectedWaitpoints",
    "batchItems",
    "dependency",
    "CheckpointRestoreEvent",
    "executionSnapshots",
    "sourceBulkActionItems",
    "destinationBulkActionItems",
    "rootTaskRun",
    "descendantRuns",
    "parentTaskRun",
    "childRuns",
    "parentTaskRunAttempt",
    "batch",
    "playgroundConversations",
    "_count",
  ];
  const where = { id: "done_run" };
  const reads: Record<string, (store: ArchiveRunStore, projection: object) => unknown> = {
    findRun: (store, projection) => store.findRun(where, projection as never),
    findRunOrThrow: (store, projection) => store.findRunOrThrow(where, projection as never),
    findRunOnPrimary: (store, projection) => store.findRunOnPrimary(where, projection as never),
    findRuns: (store, projection) => store.findRuns({ where, ...projection } as never),
    findRunsByIds: (store, projection) => store.findRunsByIds(["done_run"], projection as never),
  };

  for (const [read, call] of Object.entries(reads)) {
    for (const relation of relations) {
      for (const key of ["select", "include"]) {
        // Catches: a read that asks the archive for a related record it does not hold.
        test(`${read} with ${relation} in ${key} rejects with the error and touches no client`, async () => {
          const { store, reads: recorded } = recordedStore();
          // Scalars and the archive's own columns come first, so a check that stops early lets it through.
          const projection = {
            [key]: {
              id: true,
              status: true,
              deleteAt: true,
              changeSequence: true,
              [relation]: true,
            },
          };
          const error = await rejection(call(store, projection));
          expect(error.operation).toBe(read);
          expect(error.relation).toBe(relation);
          expect(recorded).toEqual([]);
        });
      }
    }
  }
});

describe("archive store on an unreachable archive", () => {
  const URL = "postgresql://postgres:postgres@127.0.0.1:1/archive?connect_timeout=2";
  const operations: Record<string, (store: ArchiveRunStore) => Promise<unknown>> = {
    findRun: (s) => s.findRun({ id: "done_run" }),
    findRunOrThrow: (s) => s.findRunOrThrow({ id: "done_run" }),
    findRunOnPrimary: (s) => s.findRunOnPrimary({ id: "done_run" }),
    findRuns: (s) => s.findRuns({ where: { parentTaskRunId: "done_parent" } }),
    findRunsByIds: (s) => s.findRunsByIds(["done_run"]),
    pushTags: (s) => s.pushTags("done_run", ["b"], { runtimeEnvironmentId: "env_done" }),
    recordBulkActionMembership: (s) => s.recordBulkActionMembership("done_run", "bulk_2"),
    "clearIdempotencyKey by id": (s) =>
      s.clearIdempotencyKey({ byId: { runId: "done_run", idempotencyKey: "idem_done" } }),
    "clearIdempotencyKey by predicate": (s) =>
      s.clearIdempotencyKey({
        byPredicate: {
          idempotencyKey: "idem_done",
          taskIdentifier: "done-task",
          runtimeEnvironmentId: "env_done",
        },
      }),
    "clearIdempotencyKey by public run ids": (s) =>
      s.clearIdempotencyKey({ byFriendlyIds: ["run_done_run"] }),
    updateMetadata: (s) =>
      s.updateMetadata(
        "done_run",
        {
          metadata: '{"k":2}',
          metadataVersion: { increment: 1 },
          updatedAt: new Date("2024-03-01T11:00:00.000Z"),
        },
        {}
      ),
  };

  for (const [name, operation] of Object.entries(operations)) {
    // Catches: an archive that cannot be reached answering "not found" or an empty result instead of failing.
    test(`${name} rejects with a connectivity error`, async () => {
      const writer = new RunArchivePrismaClient({ datasources: { db: { url: URL } } });
      const replica = new RunArchivePrismaClient({ datasources: { db: { url: URL } } });
      try {
        const store = new ArchiveRunStore({ writer: writer as never, replica: replica as never });
        const outcome = await operation(store).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(outcome).not.toHaveProperty("value");
        expect(isInfrastructureError((outcome as { error: unknown }).error)).toBe(true);
      } finally {
        await writer.$disconnect();
        await replica.$disconnect();
      }
    });
  }
});
