import { describe, expect, vi } from "vitest";

vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
  runOpsNewPrisma: {},
  runOpsLegacyPrisma: {},
  runOpsNewReplica: {},
  runOpsLegacyReplica: {},
}));
vi.mock("~/v3/runOpsMigration/splitMode.server", () => ({ isSplitEnabled: async () => false }));
vi.mock("~/services/platform.v3.server", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getEntitlement: vi.fn(),
  };
});

import { setupAuthenticatedEnvironment } from "@internal/run-engine/tests";
import { assertNonNullable, containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { RunEngineTriggerTaskService } from "./triggerTask.server";
import {
  buildEngine,
  CapturingParentRunValidator,
  MockPayloadProcessor,
  MockTraceEventConcern,
} from "./triggerTask.server.test.helpers";

vi.setConfig({ testTimeout: 60_000 });

function buildService(engine: any, prisma: any) {
  return new RunEngineTriggerTaskService({
    engine,
    prisma,
    payloadProcessor: new MockPayloadProcessor(),
    queueConcern: new DefaultQueueManager(prisma, engine),
    idempotencyKeyConcern: new IdempotencyKeyConcern(prisma, engine, new MockTraceEventConcern()),
    validator: new CapturingParentRunValidator(),
    traceEventConcern: new MockTraceEventConcern(),
    tracer: trace.getTracer("test", "0.0.0"),
    metadataMaximumSize: 1024 * 1024 * 1,
  });
}

// Triggers one run and returns the enableFastPath value the engine received.
async function triggerAndReadFastPath(
  engine: any,
  prisma: any,
  environment: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  orgFeatureFlags: Record<string, unknown>
) {
  const triggerSpy = vi.spyOn(engine, "trigger");
  const service = buildService(engine, prisma);
  const result = await service.call({
    taskId: "fast-path-task",
    environment: {
      ...environment,
      organization: { ...environment.organization, featureFlags: orgFeatureFlags },
    },
    body: { payload: {} },
  });
  assertNonNullable(result);
  const input = triggerSpy.mock.calls.at(-1)?.[0] as { enableFastPath?: boolean } | undefined;
  triggerSpy.mockRestore();
  return input?.enableFastPath;
}

describe("RunEngineTriggerTaskService enqueue fast path", () => {
  containerTest(
    "passes the org override for a deployed run, over the worker group setting",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

        expect(await triggerAndReadFastPath(engine, prisma, environment, {})).toBe(false);
        expect(
          await triggerAndReadFastPath(engine, prisma, environment, {
            enqueueFastPathEnabled: true,
          })
        ).toBe(true);

        await prisma.workerInstanceGroup.updateMany({ data: { enableFastPath: true } });
        expect(await triggerAndReadFastPath(engine, prisma, environment, {})).toBe(true);
        expect(
          await triggerAndReadFastPath(engine, prisma, environment, {
            enqueueFastPathEnabled: false,
          })
        ).toBe(false);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "keeps the fast path on for development runs whatever the org override says",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "DEVELOPMENT");
        expect(
          await triggerAndReadFastPath(engine, prisma, environment, {
            enqueueFastPathEnabled: false,
          })
        ).toBe(true);
      } finally {
        await engine.quit();
      }
    }
  );
});
