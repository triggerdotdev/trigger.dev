import { describe, expect, onTestFinished, vi } from "vitest";

vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
  runOpsNewPrisma: {},
  runOpsLegacyPrisma: {},
}));
vi.mock("~/v3/runOpsMigration/splitMode.server", () => ({ isSplitEnabled: async () => false }));

import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { RunEngineTriggerTaskService } from "../../app/runEngine/services/triggerTask.server";
import { ServiceValidationError } from "../../app/v3/services/common.server";
import {
  MockPayloadProcessor,
  MockTraceEventConcern,
  MockTriggerTaskValidator,
} from "./triggerTaskTestHelpers";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function nested(depth: number) {
  let value: unknown = 0;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

describe("trigger context nesting", () => {
  // Catches: a deep `context` (stored as a Json column) failed the run insert in Prisma, which the
  // trigger route answered as a 500. Two failure modes: Prisma's query engine refuses JSON nested
  // past ~120 levels, and its argument serializer overflows the stack past a few thousand.
  containerTest(
    "rejects a too deeply nested context with a 400 and creates no run",
    async ({ prisma, redisOptions }) => {
      const engine = new RunEngine({
        prisma,
        worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
        queue: { redis: redisOptions },
        runLock: { redis: redisOptions },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
          },
          baseCostInCents: 0.0005,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });
      onTestFinished(() => engine.quit());

      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const taskIdentifier = "deep-context-task";
      await setupBackgroundWorker(engine, environment, taskIdentifier);

      const service = new RunEngineTriggerTaskService({
        engine,
        prisma,
        payloadProcessor: new MockPayloadProcessor(),
        queueConcern: new DefaultQueueManager(prisma, engine),
        idempotencyKeyConcern: new IdempotencyKeyConcern(
          prisma,
          engine,
          new MockTraceEventConcern()
        ),
        validator: new MockTriggerTaskValidator(),
        traceEventConcern: new MockTraceEventConcern(),
        tracer: trace.getTracer("test", "0.0.0"),
        metadataMaximumSize: 1024 * 1024,
      });
      const trigger = (context: unknown) =>
        service
          .call({ taskId: taskIdentifier, environment, body: { payload: {}, context } })
          .catch((e: unknown) => e);

      for (const depth of [130, 10_000]) {
        const error = await trigger(nested(depth));
        expect(error).toBeInstanceOf(ServiceValidationError);
        expect(error).toMatchObject({ message: "Context is too deeply nested", status: 400 });
      }
      expect(await prisma.taskRun.count()).toBe(0);

      // Below Prisma's limit a context still saves as before.
      const result = await trigger(nested(100));
      expect(result).toMatchObject({ run: { taskIdentifier } });
      expect(await prisma.taskRun.count()).toBe(1);
    }
  );
});
