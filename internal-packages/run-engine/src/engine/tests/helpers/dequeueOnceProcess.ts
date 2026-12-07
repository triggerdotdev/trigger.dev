// Runs as its own process (spawned by strandedRunReclaim.test.ts) and dequeues one run from the
// "main" worker queue. The test kills it mid-dequeue to model a webapp process dying after a pop.
import { trace } from "@internal/tracing";
import { PrismaClient } from "@trigger.dev/database";
import { RunEngine } from "../../index.js";

async function main() {
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.DEQUEUE_ONCE_DATABASE_URL! } },
  });
  const redisOptions = JSON.parse(process.env.DEQUEUE_ONCE_REDIS_OPTIONS!);

  const engine = new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, disabled: true },
    queue: {
      redis: redisOptions,
      masterQueueConsumersDisabled: true,
      dequeueBlockingTimeoutSeconds: 5,
    },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0001,
    },
    tracer: trace.getTracer("dequeue-once", "0.0.0"),
  });

  await engine.dequeueFromWorkerQueue({ consumerId: "dequeue-once", workerQueue: "main" });
  await engine.quit();
  await prisma.$disconnect();
}

void main();
