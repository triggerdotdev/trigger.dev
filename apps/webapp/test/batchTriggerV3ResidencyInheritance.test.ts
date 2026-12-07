import { describe, expect, it, vi } from "vitest";

// Module-level db wiring is imported transitively by the service file. The mint
// helper under test never touches the DB (it is driven with injected deps), so
// these empty singletons only satisfy the import graph — same boundary pattern
// as triggerTask.server.test.ts and runEngineBatchTriggerStoreRouting.test.ts.
// A case that sets the holder answers both with its container's database, so the service's
// environment check (a control-plane read when split mode is on) reads real rows.
const dbHolder = vi.hoisted(() => ({ prisma: undefined as object | undefined }));
vi.mock("~/db.server", () => {
  const container = () =>
    new Proxy(
      {},
      { get: (_target, prop) => (dbHolder.prisma ? Reflect.get(dbHolder.prisma, prop) : undefined) }
    );
  return {
    prisma: container(),
    $replica: container(),
    runOpsNewPrisma: {},
    runOpsLegacyPrisma: {},
    runOpsNewReplica: {},
    runOpsLegacyReplica: {},
  };
});

// The routing switch is import-time config (both run-ops URLs set); this file runs with them unset.
// A case that needs the parent look-up a routing store makes turns it on here, as
// resolveBatchParentRun.server.test.ts does.
const routing = vi.hoisted(() => ({ byShard: false }));
vi.mock("~/v3/runStore.server", async (importOriginal) => ({
  ...(await importOriginal<typeof RunStoreServer>()),
  get runStoreRoutesByShard() {
    return routing.byShard;
  },
}));

import { setupAuthenticatedEnvironment } from "@internal/run-engine/tests";
import { MEMORYDB_SHARD_KEY, PostgresRunStore, UnknownShardKey } from "@internal/run-store";
import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import {
  BatchId,
  generateRunOpsId,
  generateRunOpsIdV2,
  ownerEngine,
  RunId,
} from "@trigger.dev/core/v3/isomorphic";
import { countingRunStore } from "~/runEngine/services/triggerTask.server.test.helpers";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import type * as RunStoreServer from "~/v3/runStore.server";
import {
  MemoryDbTriggerRejected,
  refuseMemoryDbBatch,
  refuseMemoryDbParentBatch,
} from "~/v3/runOpsMigration/memoryDbRejection.server";
import { BatchTriggerV3Service } from "~/v3/services/batchTriggerV3.server";

vi.setConfig({ testTimeout: 60_000 });

const CUID_LEN = 25;
const RUN_OPS_ID_LEN = 26;

// Minimal AuthenticatedEnvironment — only the fields the mint path reads
// (organizationId, id, organization.featureFlags) need to be real. A root batch
// (no parentRunId) with no run-ops id override mints cuid, which is the env-default
// branch we assert on below.
function fakeEnv(): AuthenticatedEnvironment {
  return {
    id: "env_123",
    organizationId: "org_123",
    organization: { featureFlags: {} },
  } as unknown as AuthenticatedEnvironment;
}

// Build the service with resolveMintKind forced to "cuid" (its production default
// when split is off / org not cut over), proving the CHILD branch overrides the env
// default purely from the parent's id-shape.
function buildService() {
  return new BatchTriggerV3Service(undefined, undefined, {} as any, {} as any, async () => "cuid");
}

describe("BatchTriggerV3Service child-residency inheritance", () => {
  it("a run-ops parent yields run-ops id (NEW) child friendlyIds", async () => {
    const service = buildService();
    const parentFriendlyId = RunId.toFriendlyId(
      // v1 internal id (version "1" at index 25) → NEW residency parent
      "a".repeat(RUN_OPS_ID_LEN - 1) + "1"
    );
    expect(ownerEngine(RunId.fromFriendlyId(parentFriendlyId))).toBe("NEW");

    const childFriendlyId = await (service as any).mintChildFriendlyId(fakeEnv(), parentFriendlyId);

    expect(RunId.fromFriendlyId(childFriendlyId).length).toBe(RUN_OPS_ID_LEN);
    expect(ownerEngine(RunId.fromFriendlyId(childFriendlyId))).toBe("NEW");
  });

  it("a cuid parent yields cuid (LEGACY) child friendlyIds", async () => {
    const service = buildService();
    const parentFriendlyId = RunId.generate().friendlyId; // cuid (25) → LEGACY parent
    expect(ownerEngine(RunId.fromFriendlyId(parentFriendlyId))).toBe("LEGACY");

    const childFriendlyId = await (service as any).mintChildFriendlyId(fakeEnv(), parentFriendlyId);

    expect(RunId.fromFriendlyId(childFriendlyId).length).toBe(CUID_LEN);
    expect(ownerEngine(RunId.fromFriendlyId(childFriendlyId))).toBe("LEGACY");
  });

  it("a ROOT batch (no parentRunId) mints by the env setting (cuid default here)", async () => {
    const service = buildService();
    const childFriendlyId = await (service as any).mintChildFriendlyId(fakeEnv(), undefined);
    expect(RunId.fromFriendlyId(childFriendlyId).length).toBe(CUID_LEN);
    expect(ownerEngine(RunId.fromFriendlyId(childFriendlyId))).toBe("LEGACY");
  });

  // A root batch's children are anchored to the batch's friendlyId, NOT to a
  // re-resolution of the per-org flag. Even with the env flag forced to "cuid" (a flip
  // away from the batch's residency), a run-ops batch anchor yields run-ops children — so
  // batch + children stay co-resident and TaskRun.batchId never crosses the seam.
  it("a run-ops batch anchor yields run-ops children even when the env flag resolves cuid", async () => {
    const service = buildService(); // resolveMintKind forced to "cuid"
    const batchFriendlyId = BatchId.toFriendlyId(generateRunOpsId()); // run-ops id (NEW) batch
    expect(ownerEngine(batchFriendlyId)).toBe("NEW");

    const childFriendlyId = await (service as any).mintChildFriendlyId(fakeEnv(), batchFriendlyId);

    expect(RunId.fromFriendlyId(childFriendlyId).length).toBe(RUN_OPS_ID_LEN);
    expect(ownerEngine(RunId.fromFriendlyId(childFriendlyId))).toBe("NEW");
  });

  // The cuid mirror: a cuid batch anchor yields cuid children even if the flag flipped ON.
  it("a cuid batch anchor yields cuid children even when the env flag resolves 'runOpsId'", async () => {
    const service = new BatchTriggerV3Service(
      undefined,
      undefined,
      {} as any,
      {} as any,
      async () => "runOpsId" // env flag flipped ON mid-batch
    );
    const batchFriendlyId = BatchId.generate().friendlyId; // cuid (LEGACY) batch
    expect(ownerEngine(batchFriendlyId)).toBe("LEGACY");

    const childFriendlyId = await (service as any).mintChildFriendlyId(fakeEnv(), batchFriendlyId);

    expect(RunId.fromFriendlyId(childFriendlyId).length).toBe(CUID_LEN);
    expect(ownerEngine(RunId.fromFriendlyId(childFriendlyId))).toBe("LEGACY");
  });
});

type Environment = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;

// A MemoryDB parent in the caller's environment, in the container's database.
async function seedMemoryDbParent(prisma: PrismaClient, environment: Environment) {
  const id = generateRunOpsIdV2(MEMORYDB_SHARD_KEY);
  const friendlyId = RunId.toFriendlyId(id);
  await prisma.taskRun.create({
    data: {
      id,
      engine: "V2",
      status: "EXECUTING",
      friendlyId,
      taskIdentifier: "test-task",
      payload: '{"hello":"world"}',
      payloadType: "application/json",
      traceId: "trace_1",
      spanId: "span_1",
      queue: "task/test-task",
      runtimeEnvironmentId: environment.id,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
      environmentType: environment.type,
      isTest: false,
      taskEventStore: "taskEvent",
    },
  });
  return friendlyId;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the batch to be refused");
}

// The service over the container's database, its run store counted. Development skips the
// entitlement check.
// Shard routing is on, so the service looks the MemoryDB parent up as it does in production.
async function setupMemoryDbBatch(prisma: PrismaClient, { seedParent = true } = {}) {
  dbHolder.prisma = prisma;
  routing.byShard = true;
  const environment = await setupAuthenticatedEnvironment(prisma, "DEVELOPMENT");
  const parentRunId = seedParent
    ? await seedMemoryDbParent(prisma, environment)
    : RunId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY));
  const calls: string[] = [];
  const service = new BatchTriggerV3Service(
    undefined,
    undefined,
    prisma,
    countingRunStore(calls, new PostgresRunStore({ prisma, readOnlyPrisma: prisma })),
    async () => "cuid"
  );
  return { environment, parentRunId, calls, service };
}

describe("BatchTriggerV3Service batches of MemoryDB runs", () => {
  // Catches: an item key look-up, a cleared key or a created batch for a batch of a MemoryDB run.
  postgresTest(
    "refuses a MemoryDB batch before its items' keys are checked",
    async ({ prisma }) => {
      try {
        const { environment, parentRunId, calls, service } = await setupMemoryDbBatch(prisma);
        const batchesBefore = await prisma.batchTaskRun.count();

        const error = await rejectionOf(
          service.call(environment, {
            items: [
              { task: "test-task", payload: { n: 1 }, options: { idempotencyKey: "k-1" } },
              { task: "test-task", payload: { n: 2 }, options: { idempotencyKey: "k-2" } },
            ],
            parentRunId,
          })
        );

        expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
        expect((error as MemoryDbTriggerRejected).groups).toEqual([]);
        // Only the parent's read by id comes first; no key look-up, clear or batch create.
        expect(calls).toEqual(["findRun"]);
        expect(await prisma.batchTaskRun.count()).toBe(batchesBefore);
      } finally {
        dbHolder.prisma = undefined;
        routing.byShard = false;
      }
    }
  );

  // Catches: an expired batch idempotency key cleared before a MemoryDB batch is refused.
  postgresTest(
    "refuses a MemoryDB batch before clearing an expired batch key",
    async ({ prisma }) => {
      try {
        const { environment, parentRunId, calls, service } = await setupMemoryDbBatch(prisma);
        const expired = await prisma.batchTaskRun.create({
          data: {
            friendlyId: BatchId.generate().friendlyId,
            runtimeEnvironmentId: environment.id,
            idempotencyKey: "k-batch",
            idempotencyKeyExpiresAt: new Date(Date.now() - 60_000),
          },
        });
        calls.length = 0;

        const error = await rejectionOf(
          service.call(
            environment,
            { items: [{ task: "test-task", payload: { n: 1 } }], parentRunId },
            { idempotencyKey: "k-batch" }
          )
        );

        expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
        expect((error as MemoryDbTriggerRejected).groups).toEqual([]);
        // The batch key's look-up, then the parent's read by id: no key cleared.
        expect(calls).toEqual(["findBatchTaskRunByIdempotencyKey", "findRun"]);
        const after = await prisma.batchTaskRun.findFirst({ where: { id: expired.id } });
        expect(after?.idempotencyKey).toBe("k-batch");
      } finally {
        dbHolder.prisma = undefined;
        routing.byShard = false;
      }
    }
  );

  // Catches: an expired batch key cleared, or the MemoryDB refusal answered, for a MemoryDB parent
  // that is not in the caller's environment, instead of the look-up's not-found answer.
  postgresTest(
    "answers a missing MemoryDB parent as not found before clearing an expired batch key",
    async ({ prisma }) => {
      try {
        const { environment, parentRunId, calls, service } = await setupMemoryDbBatch(prisma, {
          seedParent: false,
        });
        const expired = await prisma.batchTaskRun.create({
          data: {
            friendlyId: BatchId.generate().friendlyId,
            runtimeEnvironmentId: environment.id,
            idempotencyKey: "k-batch",
            idempotencyKeyExpiresAt: new Date(Date.now() - 60_000),
          },
        });
        calls.length = 0;

        const error = await rejectionOf(
          service.call(
            environment,
            { items: [{ task: "test-task", payload: { n: 1 } }], parentRunId },
            { idempotencyKey: "k-batch" }
          )
        );

        expect(error).toBeInstanceOf(UnknownShardKey);
        // The batch key's look-up, then the parent's read on the replica and the primary.
        expect(calls).toEqual(["findBatchTaskRunByIdempotencyKey", "findRun", "findRunOnPrimary"]);
        const after = await prisma.batchTaskRun.findFirst({ where: { id: expired.id } });
        expect(after?.idempotencyKey).toBe("k-batch");
      } finally {
        dbHolder.prisma = undefined;
        routing.byShard = false;
      }
    }
  );

  // Catches: a MemoryDB batch admitted, or a batch of any other shape refused.
  it("refuses only a batch id that names MemoryDB", () => {
    routing.byShard = true;
    try {
      const memoryDbBatch = BatchId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY));
      let error: unknown;
      try {
        refuseMemoryDbBatch(memoryDbBatch);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
      expect((error as MemoryDbTriggerRejected).groups).toEqual([]);
      expect((error as Error).message).toContain(memoryDbBatch);

      for (const batchId of [
        BatchId.generate().friendlyId,
        // A cuid whose last characters spell the MemoryDB tail: still a legacy id.
        BatchId.toFriendlyId(`c${"a".repeat(22)}m2`),
        BatchId.toFriendlyId(generateRunOpsId()),
        BatchId.toFriendlyId(generateRunOpsIdV2("a")),
      ]) {
        expect(() => refuseMemoryDbBatch(batchId)).not.toThrow();
      }
    } finally {
      routing.byShard = false;
    }
  });

  // Catches: a batch refused for an m-shaped id when the run store does not route by shard
  // (self-hosting with the run-ops URLs unset), where no store under m can exist.
  it("refuses no batch when the run store does not route by shard", () => {
    routing.byShard = false;
    const memoryDbBatch = BatchId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY));
    const memoryDbParent = RunId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY));
    expect(() => refuseMemoryDbBatch(memoryDbBatch)).not.toThrow();
    expect(() => refuseMemoryDbParentBatch(memoryDbParent)).not.toThrow();
  });
});
