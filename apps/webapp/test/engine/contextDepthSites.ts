// Shared setup for the trigger `context` depth tests: every place a caller's `context` is written,
// driven end to end against a real Postgres and run engine. The test file must mock the modules
// listed in its header, with `H` from `contextDepthHolder` wired into the TriggerTaskService mock.
import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { trace } from "@opentelemetry/api";
import type { PrismaClient } from "@trigger.dev/database";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { RunEngineBatchTriggerService } from "~/runEngine/services/batchTrigger.server";
import { RunEngineTriggerTaskService } from "~/runEngine/services/triggerTask.server";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { createDrainerHandler } from "~/v3/mollifier/mollifierDrainerHandler.server";
import { deserialiseMollifierSnapshot } from "~/v3/mollifier/mollifierSnapshot.server";
import { captureInfrastructureErrors } from "~/utils/prismaErrors";
import { BatchTriggerV3Service } from "~/v3/services/batchTriggerV3.server";
import {
  MockPayloadProcessor,
  MockTraceEventConcern,
  MockTriggerTaskValidator,
} from "./triggerTaskTestHelpers";

export { nestedArrays, nestedMixed, nestedObjects } from "../utils/contextNesting";

class CapturingBuffer {
  public accepted: Array<{ runId: string; envId: string; orgId: string; payload: string }> = [];
  async accept(input: { runId: string; envId: string; orgId: string; payload: string }) {
    this.accepted.push(input);
    return true;
  }
  async pop() {
    return null;
  }
  async ack() {}
  async requeue() {}
  async fail() {
    return false;
  }
  async getEntry() {
    return null;
  }
  async listEnvs(): Promise<string[]> {
    return [];
  }
  async getEntryTtlSeconds(): Promise<number> {
    return -1;
  }
  async evaluateTrip() {
    return { tripped: false, count: 0 };
  }
  async close() {}
}

/** Set the global `triggerContextDepthCheck` flag (undefined removes it) and reload the snapshot. */
export async function setDepthCheckFlag(prisma: PrismaClient, value: unknown) {
  await prisma.featureFlag.deleteMany({ where: { key: "triggerContextDepthCheck" } });
  if (value !== undefined) {
    await prisma.featureFlag.create({
      data: { key: "triggerContextDepthCheck", value: value as never },
    });
  }
  await globalFlagsRegistry.reload();
}

export type Outcome = { saved: true; runIds: string[] } | { saved: false; error: unknown };

export async function setupContextSites(
  prisma: PrismaClient,
  redisOptions: ConstructorParameters<typeof RunEngine>[0]["queue"]["redis"],
  holder: { service?: RunEngineTriggerTaskService; prisma?: PrismaClient; runStore?: unknown }
) {
  // The webapp's client has query extensions, which change how Prisma handles the arguments: it
  // deep-clones them first. Every site writes through one, as in the webapp.
  prisma = captureInfrastructureErrors(prisma);
  holder.prisma = prisma;
  const engine = new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: { redis: redisOptions },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: { "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 } },
      baseCostInCents: 0.0005,
    },
    tracer: trace.getTracer("test", "0.0.0"),
  });

  holder.runStore = engine.runStore;
  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  const taskIdentifier = "context-depth-task";
  await setupBackgroundWorker(engine, environment, taskIdentifier);

  const makeService = (mollify: boolean, buffer?: CapturingBuffer) =>
    new RunEngineTriggerTaskService({
      engine,
      prisma,
      payloadProcessor: new MockPayloadProcessor(),
      queueConcern: new DefaultQueueManager(prisma, engine),
      idempotencyKeyConcern: new IdempotencyKeyConcern(prisma, engine, new MockTraceEventConcern()),
      validator: new MockTriggerTaskValidator(),
      traceEventConcern: new MockTraceEventConcern(),
      tracer: trace.getTracer("test", "0.0.0"),
      metadataMaximumSize: 1024 * 1024,
      ...(mollify
        ? {
            evaluateGate: async () => ({
              action: "mollify" as const,
              decision: {
                divert: true as const,
                reason: "per_env_rate" as const,
                count: 150,
                threshold: 100,
                windowMs: 200,
                holdMs: 500,
              },
            }),
            getMollifierBuffer: () => buffer as never,
            isMollifierGloballyEnabled: () => true,
          }
        : {}),
    });

  // Batch items go through TriggerTaskService, which the test file mocks to use this service.
  holder.service = makeService(false);

  const runStatus = async (friendlyId: string) =>
    (await prisma.taskRun.findFirst({ where: { friendlyId }, select: { status: true } }))?.status;

  const sites = {
    async direct(context: unknown, options?: Record<string, unknown>): Promise<Outcome> {
      try {
        const result = await holder.service!.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: {}, context, options },
        });
        return { saved: true, runIds: [result!.run.friendlyId] };
      } catch (error) {
        return { saved: false, error };
      }
    },

    /** Mollify the trigger, then replay the buffered snapshot through the real drainer handler. */
    async mollifyAndDrain(context: unknown): Promise<Outcome & { accepted: boolean }> {
      const buffer = new CapturingBuffer();
      try {
        await makeService(true, buffer).call({
          taskId: taskIdentifier,
          environment,
          body: { payload: {}, context },
        });
      } catch (error) {
        return { saved: false, error, accepted: false };
      }
      const entry = buffer.accepted[0]!;
      try {
        await createDrainerHandler({ engine, prisma })({
          runId: entry.runId,
          envId: entry.envId,
          orgId: entry.orgId,
          payload: deserialiseMollifierSnapshot(entry.payload),
          attempts: 0,
          createdAt: new Date(),
        } as never);
      } catch (error) {
        return { saved: false, error, accepted: true };
      }
      const status = await runStatus(entry.runId);
      return status && status !== "SYSTEM_FAILURE"
        ? { saved: true, runIds: [entry.runId], accepted: true }
        : { saved: false, error: new Error(`drained run status ${status}`), accepted: true };
    },

    async v1Batch(
      contexts: unknown[],
      batchOptions?: { idempotencyKey?: string }
    ): Promise<Outcome> {
      const service = new BatchTriggerV3Service(
        undefined,
        undefined,
        prisma,
        engine.runStore,
        async () => "cuid"
      );
      try {
        const result = await service.call(
          environment,
          { items: contexts.map((context) => ({ task: taskIdentifier, payload: {}, context })) },
          batchOptions
        );
        return { saved: true, runIds: result.runs.map((r) => r.id) };
      } catch (error) {
        return { saved: false, error };
      }
    },

    async v2Batch(contexts: unknown[]): Promise<Outcome> {
      const service = new RunEngineBatchTriggerService(undefined, prisma, engine);
      try {
        const result = await service.call(environment, {
          items: contexts.map((context) => ({ task: taskIdentifier, payload: {}, context })),
        });
        const runs = await prisma.taskRun.findMany({
          where: { batch: { friendlyId: result.id } },
          select: { friendlyId: true, status: true },
        });
        const failed = runs.filter((r) => r.status === "SYSTEM_FAILURE");
        return failed.length === 0 && runs.length === contexts.length
          ? { saved: true, runIds: runs.map((r) => r.friendlyId) }
          : { saved: false, error: new Error(`v2 batch: ${failed.length} SYSTEM_FAILURE runs`) };
      } catch (error) {
        return { saved: false, error };
      }
    },
  };

  return { engine, environment, taskIdentifier, sites, runStatus };
}
