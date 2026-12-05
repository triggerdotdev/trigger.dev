import { describe, expect, it, vi } from "vitest";

// Drives the real v1 and v2 batch services up to the step that serializes the items. Every writer
// is a spy, so the test can check the batch is rejected before anything is created.
const H = vi.hoisted(() => ({
  createBatchTaskRun: undefined as any,
  enqueue: undefined as any,
}));

vi.mock("~/db.server", async () => {
  const { Prisma } = await import("@trigger.dev/database");
  return {
    prisma: {},
    $replica: {},
    runOpsNewReplicaClient: {},
    runOpsLegacyReplica: {},
    runOpsSplitReadEnabled: false,
    sqlDatabaseSchema: Prisma.sql([`public`]),
  };
});

vi.mock("~/v3/runEngine.server", () => ({ engine: {} }));
vi.mock("~/v3/runStore.server", () => ({ runStore: {} }));
vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({
  controlPlaneResolver: { assertEnvExists: async () => undefined },
}));
vi.mock("~/v3/runOpsMigration/mintBatchFriendlyId.server", async () => {
  const { BatchId } = await import("@trigger.dev/core/v3/isomorphic");
  return {
    mintBatchFriendlyId: async () => BatchId.generate(),
    batchIdForMintKind: () => BatchId.generate(),
  };
});
vi.mock("~/v3/runOpsMigration/resolveRootResidency.server", () => ({
  rootResidency: { allowsRootBatch: async () => false },
}));
vi.mock("~/v3/queueSizeLimits.server", () => ({
  guardQueueSizeLimitsForEnv: async () => ({ isWithinLimits: true }),
}));
vi.mock("~/v3/batchTriggerWorker.server", () => ({
  batchTriggerWorker: { enqueue: (...args: unknown[]) => H.enqueue(...args) },
}));

import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { RunEngineBatchTriggerService } from "~/runEngine/services/batchTrigger.server";
import { BatchTriggerV3Service } from "~/v3/services/batchTriggerV3.server";
import { ServiceValidationError } from "~/v3/services/common.server";

function nested(depth: number) {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

const environment = {
  id: "env_1",
  type: "DEVELOPMENT",
  organizationId: "org_1",
  projectId: "proj_1",
  organization: { id: "org_1", featureFlags: {} },
  project: { id: "proj_1" },
} as unknown as AuthenticatedEnvironment;

const items = [{ task: "my-task", payload: {}, options: { metadata: nested(10_000) } }];

const tooDeep = { message: "Batch items are too deeply nested to serialize", status: 400 };

describe("batch trigger with deeply nested item options", () => {
  // Catches: a deep options.metadata on a v1 batch item was reported as a too deeply nested payload.
  it("v1 names the batch items, not the payload, and creates nothing", async () => {
    H.createBatchTaskRun = vi.fn();
    H.enqueue = vi.fn();
    const runStore = { createBatchTaskRun: H.createBatchTaskRun } as any;
    const service = new BatchTriggerV3Service(
      undefined,
      undefined,
      {} as any,
      runStore,
      async () => "cuid"
    );

    const error = await service.call(environment, { items } as any).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject(tooDeep);
    expect(H.createBatchTaskRun).not.toHaveBeenCalled();
    expect(H.enqueue).not.toHaveBeenCalled();
  });

  // Catches: the same misleading payload message on the v2 batch route.
  it("v2 names the batch items, not the payload, and creates nothing", async () => {
    H.createBatchTaskRun = vi.fn();
    H.enqueue = vi.fn();
    const engine = { runStore: { createBatchTaskRun: H.createBatchTaskRun } } as any;
    const service = new RunEngineBatchTriggerService(undefined, {} as any, engine);

    const error = await service.call(environment, { items } as any).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceValidationError);
    expect(error).toMatchObject(tooDeep);
    expect(H.createBatchTaskRun).not.toHaveBeenCalled();
    expect(H.enqueue).not.toHaveBeenCalled();
  });
});
