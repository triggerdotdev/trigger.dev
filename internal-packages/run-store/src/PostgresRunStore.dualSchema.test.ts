import { heteroPostgresTest, heteroRunOpsPostgresTest } from "@internal/testcontainers";
import { Prisma, type PrismaClient } from "@trigger.dev/database";
import type { RunOpsPrismaClient } from "@internal/run-ops-database";
import { describe, expect } from "vitest";
import { PostgresRunStore } from "./PostgresRunStore.js";
import type { CreateRunInput, RunAssociatedWaitpointInput } from "./types.js";

// The store's structural client accepts either backing Prisma client; the two generated
// clients are nominally distinct so we widen at the boundary, exactly as buildRunStore does.
type AnyClient = PrismaClient | RunOpsPrismaClient;

// The dedicated subset schema has no Organization/Project/RuntimeEnvironment models and the
// run-ops TaskRun/Waitpoint carry FK-free scalar ids, so on that variant we mint synthetic
// ids; on legacy we seed the real owning rows the FKs require.
async function seedEnvironment(
  prisma: AnyClient,
  schemaVariant: "legacy" | "dedicated",
  slugSuffix: string
) {
  if (schemaVariant === "dedicated") {
    return {
      organization: { id: `org_${slugSuffix}` },
      project: { id: `proj_${slugSuffix}` },
      environment: { id: `env_${slugSuffix}` },
    };
  }

  const organization = await (prisma as PrismaClient).organization.create({
    data: { title: `Org ${slugSuffix}`, slug: `org-${slugSuffix}` },
  });
  const project = await (prisma as PrismaClient).project.create({
    data: {
      name: `Project ${slugSuffix}`,
      slug: `project-${slugSuffix}`,
      externalRef: `proj_${slugSuffix}`,
      organizationId: organization.id,
    },
  });
  const environment = await (prisma as PrismaClient).runtimeEnvironment.create({
    data: {
      type: "DEVELOPMENT",
      slug: "dev",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: `tr_dev_${slugSuffix}`,
      pkApiKey: `pk_dev_${slugSuffix}`,
      shortcode: `short_${slugSuffix}`,
    },
  });
  return { organization, project, environment };
}

function buildAssociatedWaitpoint(params: {
  id: string;
  friendlyId: string;
  projectId: string;
  environmentId: string;
}): RunAssociatedWaitpointInput {
  return {
    id: params.id,
    friendlyId: params.friendlyId,
    type: "RUN",
    status: "PENDING",
    idempotencyKey: `idem_${params.id}`,
    userProvidedIdempotencyKey: false,
    projectId: params.projectId,
    environmentId: params.environmentId,
  };
}

function buildCreateRunInput(params: {
  runId: string;
  friendlyId: string;
  taskIdentifier: string;
  organizationId: string;
  projectId: string;
  runtimeEnvironmentId: string;
  associatedWaitpoint?: RunAssociatedWaitpointInput;
}): CreateRunInput {
  return {
    data: {
      id: params.runId,
      engine: "V2",
      status: "PENDING",
      friendlyId: params.friendlyId,
      runtimeEnvironmentId: params.runtimeEnvironmentId,
      environmentType: "DEVELOPMENT",
      organizationId: params.organizationId,
      projectId: params.projectId,
      taskIdentifier: params.taskIdentifier,
      payload: '{"hello":"world"}',
      payloadType: "application/json",
      context: { foo: "bar" },
      traceContext: { trace: "ctx" },
      traceId: "trace_1",
      spanId: "span_1",
      runTags: ["alpha", "beta"],
      queue: "task/my-task",
      isTest: false,
      taskEventStore: "taskEvent",
      depth: 0,
      createdAt: new Date("2024-01-01T00:00:00.000Z"),
    },
    snapshot: {
      engine: "V2",
      executionStatus: "RUN_CREATED",
      description: "Run was created",
      runStatus: "PENDING",
      environmentId: params.runtimeEnvironmentId,
      environmentType: "DEVELOPMENT",
      projectId: params.projectId,
      organizationId: params.organizationId,
    },
    associatedWaitpoint: params.associatedWaitpoint,
  };
}

async function seedPendingWaitpoint(
  prisma: AnyClient,
  params: { id: string; friendlyId: string; projectId: string; environmentId: string }
) {
  return (prisma as PrismaClient).waitpoint.create({
    data: {
      id: params.id,
      friendlyId: params.friendlyId,
      type: "MANUAL",
      status: "PENDING",
      idempotencyKey: `idem_${params.id}`,
      userProvidedIdempotencyKey: false,
      projectId: params.projectId,
      environmentId: params.environmentId,
    },
  });
}

// Strip the prisma-managed / connection-volatile columns so two waitpoint rows born on
// different physical DBs (and via different code paths) compare field-for-field.
function normalizeWaitpoint(row: Record<string, unknown> | null) {
  if (!row) return row;
  const r = { ...row };
  delete r.createdAt;
  delete r.updatedAt;
  return r;
}

// Runs the same createRun + snapshot scenario against any (client, schemaVariant) pair and
// returns the observable shapes the interface contract promises, so the legacy and dedicated
// runs can be asserted equivalent.
async function runScenario(
  prisma: AnyClient,
  schemaVariant: "legacy" | "dedicated",
  suffix: string
) {
  const store = new PostgresRunStore({
    prisma: prisma as never,
    readOnlyPrisma: prisma as never,
    schemaVariant,
  });
  const env = await seedEnvironment(prisma, schemaVariant, suffix);

  const runId = `run_dual_${suffix}`;
  const created = await store.createRun(
    buildCreateRunInput({
      runId,
      friendlyId: `run_friendly_${suffix}`,
      taskIdentifier: "my-task",
      organizationId: env.organization.id,
      projectId: env.project.id,
      runtimeEnvironmentId: env.environment.id,
      associatedWaitpoint: buildAssociatedWaitpoint({
        id: `wp_assoc_${suffix}`,
        friendlyId: `waitpoint_assoc_${suffix}`,
        projectId: env.project.id,
        environmentId: env.environment.id,
      }),
    })
  );

  // The run read that pulls the associatedWaitpoint back (rewriteDebouncedRun shape).
  const rewritten = await store.rewriteDebouncedRun(runId, {
    payload: '{"hello":"again"}',
    payloadType: "application/json",
  });

  // Two pending waitpoints to complete via a snapshot.
  const w1 = `wp_${suffix}_1`;
  const w2 = `wp_${suffix}_2`;
  await seedPendingWaitpoint(prisma, {
    id: w1,
    friendlyId: `waitpoint_${suffix}_1`,
    projectId: env.project.id,
    environmentId: env.environment.id,
  });
  await seedPendingWaitpoint(prisma, {
    id: w2,
    friendlyId: `waitpoint_${suffix}_2`,
    projectId: env.project.id,
    environmentId: env.environment.id,
  });

  const ids = {
    environmentId: env.environment.id,
    environmentType: "DEVELOPMENT" as const,
    projectId: env.project.id,
    organizationId: env.organization.id,
  };

  const snapshot = await store.createExecutionSnapshot({
    run: { id: runId, status: "EXECUTING", attemptNumber: 1 },
    snapshot: { executionStatus: "EXECUTING_WITH_WAITPOINTS", description: "with waitpoints" },
    completedWaitpoints: [
      { id: w2, index: 1 },
      { id: w1, index: 0 },
    ],
    ...ids,
  });

  const latest = await store.findLatestExecutionSnapshot(runId);
  const joinIds = await store.findSnapshotCompletedWaitpointIds(snapshot.id);

  return {
    runId,
    created,
    rewritten,
    snapshot,
    latest,
    joinIds,
    waitpointId: `wp_assoc_${suffix}`,
    w1,
    w2,
  };
}

function assertScenario(r: Awaited<ReturnType<typeof runScenario>>) {
  // createRun returns the run with its associatedWaitpoint hydrated.
  expect(r.created.id).toBe(r.runId);
  expect(r.created.associatedWaitpoint).not.toBeNull();
  expect(r.created.associatedWaitpoint!.id).toBe(r.waitpointId);
  expect(r.created.associatedWaitpoint!.type).toBe("RUN");
  expect(r.created.associatedWaitpoint!.completedByTaskRunId).toBe(r.runId);

  // The run read hydrates the same associatedWaitpoint.
  expect(r.rewritten.associatedWaitpoint).not.toBeNull();
  expect(r.rewritten.associatedWaitpoint!.id).toBe(r.waitpointId);

  // The snapshot create derives completedWaitpointOrder by index (w1 index 0, w2 index 1).
  expect(r.snapshot.completedWaitpointOrder).toEqual([r.w1, r.w2]);

  // The join read returns both completed waitpoints (set-equal).
  expect([...r.joinIds].sort()).toEqual([r.w1, r.w2].sort());

  // findLatest hydrates completedWaitpoints (set-equal) and the (null) checkpoint.
  expect(r.latest).not.toBeNull();
  expect(r.latest!.id).toBe(r.snapshot.id);
  expect(r.latest!.checkpoint).toBeNull();
  expect(r.latest!.completedWaitpoints.map((w) => w.id).sort()).toEqual([r.w1, r.w2].sort());
}

describe("PostgresRunStore dual-schema (P2-store-bodies)", () => {
  // Legacy variant over the full @trigger.dev/database schema — existing behavior must hold.
  heteroPostgresTest(
    "createRun + snapshot relation ops work on the LEGACY client (schemaVariant=legacy)",
    async ({ prisma14 }) => {
      const r = await runScenario(prisma14, "legacy", "leg");
      assertScenario(r);
    }
  );

  // Dedicated variant over the @internal/run-ops-database SUBSET schema — RED before this
  // task (Prisma validation error on associatedWaitpoint/completedWaitpoints), GREEN after.
  heteroRunOpsPostgresTest(
    "createRun + snapshot relation ops work on the DEDICATED RunOpsPrismaClient (schemaVariant=dedicated)",
    async ({ prisma17 }) => {
      const r = await runScenario(prisma17, "dedicated", "ded");
      assertScenario(r);
    }
  );

  // Cross-variant equivalence: the observable return contract is the same regardless of which
  // backing schema produced it.
  heteroRunOpsPostgresTest(
    "legacy and dedicated produce equivalent return shapes",
    async ({ prisma14, prisma17 }) => {
      const legacy = await runScenario(prisma14, "legacy", "xleg");
      const dedicated = await runScenario(prisma17, "dedicated", "xded");

      // Associated waitpoint: normalize per-DB volatile columns, the rest must match.
      const legW = normalizeWaitpoint(
        legacy.created.associatedWaitpoint as unknown as Record<string, unknown>
      );
      const dedW = normalizeWaitpoint(
        dedicated.created.associatedWaitpoint as unknown as Record<string, unknown>
      );
      // Both carry the same friendlyId/type/status/completedByTaskRunId-shaped contract;
      // ids differ by suffix so compare the structural keys that must agree.
      expect(legW!.type).toEqual(dedW!.type);
      expect(legW!.status).toEqual(dedW!.status);
      expect((legW as Record<string, unknown>).outputType).toEqual(
        (dedW as Record<string, unknown>).outputType
      );

      // completedWaitpointOrder derivation is variant-independent.
      expect(legacy.snapshot.completedWaitpointOrder.length).toEqual(
        dedicated.snapshot.completedWaitpointOrder.length
      );
      expect(legacy.latest!.completedWaitpoints.length).toEqual(
        dedicated.latest!.completedWaitpoints.length
      );
    }
  );

  // expireRunsBatch dedicated-fixture: RED before fix (Prisma.join mis-binds on dedicated client
  // → 42601-class error), GREEN after (= ANY(ids::text[]) path).
  heteroRunOpsPostgresTest(
    "expireRunsBatch sets EXPIRED on the DEDICATED RunOpsPrismaClient (schemaVariant=dedicated)",
    async ({ prisma17 }) => {
      const store = new PostgresRunStore({
        prisma: prisma17 as never,
        readOnlyPrisma: prisma17 as never,
        schemaVariant: "dedicated",
      });

      // Dedicated subset has no Organization/Project/RuntimeEnvironment tables — use synthetic ids.
      const orgId = "org_expbatch_ded";
      const projId = "proj_expbatch_ded";
      const envId = "env_expbatch_ded";

      const runId1 = "run_expbatch_ded_1";
      const runId2 = "run_expbatch_ded_2";

      for (const id of [runId1, runId2]) {
        await prisma17.taskRun.create({
          data: {
            id,
            engine: "V2",
            status: "PENDING",
            friendlyId: `friendly_${id}`,
            runtimeEnvironmentId: envId,
            environmentType: "DEVELOPMENT",
            organizationId: orgId,
            projectId: projId,
            taskIdentifier: "my-task",
            payload: "{}",
            payloadType: "application/json",
            traceContext: {},
            traceId: `trace_${id}`,
            spanId: `span_${id}`,
            queue: "task/my-task",
            isTest: false,
            taskEventStore: "taskEvent",
            depth: 0,
          },
        });
      }

      const now = new Date("2026-06-01T12:00:00.000Z");
      const error = {
        type: "STRING_ERROR" as const,
        raw: "Run expired because the TTL was reached",
      };

      const count = await store.expireRunsBatch([runId1, runId2], { error, now });

      expect(count).toBe(2);

      for (const id of [runId1, runId2]) {
        const row = await prisma17.taskRun.findUniqueOrThrow({
          where: { id },
          select: { status: true, completedAt: true, expiredAt: true, updatedAt: true },
        });
        expect(row.status).toBe("EXPIRED");
        expect(row.completedAt).toEqual(now);
        expect(row.expiredAt).toEqual(now);
        expect(row.updatedAt).toEqual(now);
      }
    }
  );
});

describe("native waitpoint marker", () => {
  for (const dedicated of [false, true]) {
    const fixture = dedicated ? heteroRunOpsPostgresTest : heteroPostgresTest;
    fixture(
      `marking is monotonic without redundant row versions (${dedicated ? "dedicated" : "legacy"})`,
      async ({ prisma17 }) => {
        const schemaVariant = dedicated ? "dedicated" : "legacy";
        const client = prisma17 as unknown as PrismaClient;
        const store = new PostgresRunStore({
          prisma: prisma17 as never,
          readOnlyPrisma: prisma17 as never,
          schemaVariant,
        });
        const env = await seedEnvironment(prisma17, schemaVariant, "marker");
        for (const initial of [undefined, { triggerSource: "sdk", workerCell: "cell-a" }]) {
          const runId = initial ? "marker-annotated" : "marker-null";
          const input = buildCreateRunInput({
            runId,
            friendlyId: `run_${runId}`,
            taskIdentifier: "task",
            organizationId: env.organization.id,
            projectId: env.project.id,
            runtimeEnvironmentId: env.environment.id,
          });
          if (initial) input.data.annotations = initial;
          await store.createRun(input);
          const versions = () =>
            client.$queryRaw<
              Array<{ xmin: string; annotations: Record<string, unknown> | null }>
            >`SELECT xmin::text, "annotations" FROM "TaskRun" WHERE id = ${runId}`;
          const before = (await versions())[0]!;
          expect(before.annotations).toEqual(initial ?? null);
          // Race the FIRST mark with an unrelated JSONB merge on the unmarked row.
          await Promise.all([
            store.markRunWaitpointsOnStore(runId),
            client.$executeRaw`
              UPDATE "TaskRun"
              SET "annotations" = COALESCE("annotations", '{}'::jsonb) || '{"independent":"kept"}'::jsonb
              WHERE id = ${runId}
            `,
          ]);
          const first = (await versions())[0]!;
          expect(first.annotations).toEqual({
            ...initial,
            waitpointsOnStore: true,
            independent: "kept",
          });
          expect(first.xmin).not.toBe(before.xmin);
          await store.markRunWaitpointsOnStore(runId);
          expect((await versions())[0]!.xmin).toBe(first.xmin);
        }
        await expect(store.markRunWaitpointsOnStore("missing-run")).rejects.toMatchObject({
          code: "P2025",
        });
      }
    );
  }
});

describe("run-ops store answers for a completed run", () => {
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
    act: (store: PostgresRunStore) => Promise<unknown>;
    answer: (outcome: Outcome, before: Rows, after: Rows) => void;
    // The completed run's columns the change writes, with their new values. Omitted: no row changes.
    writes?: Record<string, unknown>;
  };

  // The parent run and the batch exist because the run-ops schema keeps those foreign keys. The other
  // environment's run shares the key and task, so only the environment keeps a clear off it.
  async function seedCompletedRuns(prisma17: RunOpsPrismaClient) {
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
    } as const;
    await prisma17.batchTaskRun.create({
      data: { id: BATCH, friendlyId: "batch_done", runtimeEnvironmentId: ENV },
    });
    await prisma17.taskRun.create({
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
    await prisma17.taskRun.create({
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
    await prisma17.taskRun.create({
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
    await prisma17.taskRun.create({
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
    await prisma17.taskRun.create({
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
      },
    });
  }

  async function readRows(prisma17: RunOpsPrismaClient): Promise<Rows> {
    const rows: Rows = {};
    for (const id of SEEDED) {
      rows[id] = await prisma17.taskRun.findUnique({ where: { id } });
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
      whole: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) => s.findRun(where),
      narrow: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) =>
        s.findRun(where, { select: NARROW }),
      missingAnswer: (outcome: Outcome) => expect(valueOf(outcome)).toBeNull(),
    },
    {
      method: "findRunOrThrow",
      whole: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) => s.findRunOrThrow(where),
      narrow: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) =>
        s.findRunOrThrow(where, { select: NARROW }),
      missingAnswer: expectP2025,
    },
    {
      method: "findRunOnPrimary",
      whole: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) => s.findRunOnPrimary(where),
      narrow: (s: PostgresRunStore, where: Prisma.TaskRunWhereInput) =>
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
              act: (s: PostgresRunStore) =>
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
  ];

  for (const c of cases) {
    // Catches: the run-ops store answering a completed run's read or change, or writing its row, other than base does.
    heteroRunOpsPostgresTest(c.name, async ({ prisma17 }) => {
      await seedCompletedRuns(prisma17);
      const store = new PostgresRunStore({
        prisma: prisma17 as never,
        readOnlyPrisma: prisma17 as never,
        schemaVariant: "dedicated",
      });
      const before = await readRows(prisma17);
      const outcome: Outcome = await c.act(store).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      const after = await readRows(prisma17);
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
    });
  }
});
