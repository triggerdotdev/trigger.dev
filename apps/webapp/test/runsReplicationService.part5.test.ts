import { ClickHouse } from "@internal/clickhouse";
import { replicationContainerTest } from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import type { PrismaClient } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { ClickhouseFactory, type ClientType } from "~/services/clickhouse/clickhouseFactory.server";
import type { OrganizationDataStoresRegistry } from "~/services/dataStores/organizationDataStoresRegistry.server";
import { RunsReplicationService } from "~/services/runsReplicationService.server";
import type { FlushedRunOutcome, TaskRunInsert } from "~/services/runsReplicationService.server";
import {
  expectFlushLsnHoldsPastIdleWal,
  withShortWalSenderTimeout,
} from "./utils/replicationUtils";
import { TestReplicationClickhouseFactory } from "./utils/testReplicationClickhouseFactory";
import { createInMemoryMetrics } from "./utils/tracing";

vi.setConfig({ testTimeout: 60_000 });

const orgRoutingRegistryStub = {
  isLoaded: true,
  isReady: Promise.resolve(),
  get: () => null,
} as unknown as OrganizationDataStoresRegistry;

/** Routes each organisation's replication rows to the client named for it. */
class OrgRoutingClickhouseFactory extends ClickhouseFactory {
  constructor(private readonly routes: Map<string, ClickHouse>) {
    super(orgRoutingRegistryStub);
  }

  override getClickhouseForOrganizationSync(
    organizationId: string,
    clientType: ClientType
  ): ClickHouse {
    const routed = clientType === "replication" ? this.routes.get(organizationId) : undefined;
    return routed ?? super.getClickhouseForOrganizationSync(organizationId, clientType);
  }
}

type MetricPoint = { attributes: Record<string, unknown>; value: unknown };

async function metricPoints(
  metricsHelper: ReturnType<typeof createInMemoryMetrics>,
  name: string
): Promise<MetricPoint[]> {
  // Cumulative temporality: the latest export holds the totals.
  const latest = (await metricsHelper.getMetrics()).at(-1);
  const points: MetricPoint[] = [];
  if (latest) {
    for (const scopeMetrics of latest.scopeMetrics) {
      for (const metric of scopeMetrics.metrics) {
        if (metric.descriptor.name === name) {
          points.push(...(metric.dataPoints as MetricPoint[]));
        }
      }
    }
  }
  return points;
}

async function counterValue(
  metricsHelper: ReturnType<typeof createInMemoryMetrics>,
  name: string,
  attribute: string,
  value: unknown
) {
  const points = await metricPoints(metricsHelper, name);
  return points
    .filter((p) => p.attributes[attribute] === value)
    .reduce((sum, p) => sum + Number(p.value), 0);
}

async function seedOrgEnvironment(prisma: PrismaClient, slug: string) {
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug,
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: slug,
      pkApiKey: slug,
      shortcode: slug,
    },
  });
  return { organizationId: organization.id, projectId: project.id, environmentId: environment.id };
}

function runData(env: Awaited<ReturnType<typeof seedOrgEnvironment>>, name: string) {
  return {
    friendlyId: `run_${name}_${Date.now()}`,
    taskIdentifier: "my-task",
    payload: JSON.stringify({ name }),
    payloadType: "application/json",
    traceId: `trace-${name}`,
    spanId: `span-${name}`,
    queue: "task/my-task",
    runtimeEnvironmentId: env.environmentId,
    projectId: env.projectId,
    organizationId: env.organizationId,
    environmentType: "PRODUCTION" as const,
    engine: "V2" as const,
    status: "PENDING" as const,
  };
}

function visibleRunQuery(clickhouse: ClickHouse) {
  return clickhouse.reader.query({
    name: "runs-replication-routing-visible",
    query:
      "SELECT run_id FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.object({ run_id: z.string() }),
    params: z.object({ run_id: z.string() }),
  });
}

function payloadQuery(clickhouse: ClickHouse) {
  return clickhouse.reader.query({
    name: "runs-replication-routing-payload",
    query: "SELECT run_id FROM trigger_dev.raw_task_runs_payload_v1 WHERE run_id = {run_id:String}",
    schema: z.object({ run_id: z.string() }),
    params: z.object({ run_id: z.string() }),
  });
}

async function isVisible(clickhouse: ClickHouse, runId: string) {
  const [error, rows] = await visibleRunQuery(clickhouse)({ run_id: runId });
  expect(error).toBeNull();
  return (rows?.length ?? 0) > 0;
}

type Settlement = {
  flushId: string;
  batch: readonly TaskRunInsert[];
} & ({ outcomes: FlushedRunOutcome[] } | { error: Error });

/** The outcome of the run's item presented as `event`, from the first settlement with outcomes. */
function outcomeOf(settlements: Settlement[], runId: string, event: TaskRunInsert["event"]) {
  for (const settlement of settlements) {
    if (!("outcomes" in settlement)) continue;
    const index = settlement.batch.findIndex((i) => i.run.id === runId && i.event === event);
    if (index >= 0) return settlement.outcomes[index];
  }
  return undefined;
}

async function waitForOutcome(
  settlements: Settlement[],
  runId: string,
  event: TaskRunInsert["event"]
) {
  return await vi.waitFor(
    () => {
      const outcome = outcomeOf(settlements, runId, event);
      expect(outcome).toBeDefined();
      return outcome!;
    },
    { timeout: 30_000, interval: 100 }
  );
}

function expectEverySettlementHolds(settlements: Settlement[]) {
  for (const settlement of settlements) {
    if ("outcomes" in settlement) expect(settlement.outcomes).toHaveLength(settlement.batch.length);
  }
}

/** Throws for one organisation's ClickHouse, as a broken data-store route would. */
class ThrowingClickhouseFactory extends OrgRoutingClickhouseFactory {
  constructor(
    routes: Map<string, ClickHouse>,
    private readonly throwFor: string
  ) {
    super(routes);
  }

  override getClickhouseForOrganizationSync(organizationId: string, clientType: ClientType) {
    if (organizationId === this.throwFor) {
      throw new Error(`no ClickHouse for organisation ${organizationId}`);
    }
    return super.getClickhouseForOrganizationSync(organizationId, clientType);
  }
}

const sent = (taskRun: "returned" | "failed", payload: "returned" | "failed" | "none") =>
  ({ kind: "sent", taskRun, payload }) satisfies FlushedRunOutcome;

describe("RunsReplicationService (part 5/7)", () => {
  replicationContainerTest(
    "should replicate all events in a single transaction (insert, update)",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-multi-event-tx",
        logLevel: "warn",
      });

      const runsReplicationService = new RunsReplicationService({
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        pgConnectionUrl: postgresContainer.getConnectionUri(),
        serviceName: "runs-replication-multi-event-tx",
        slotName: "task_runs_to_clickhouse_v1",
        publicationName: "task_runs_to_clickhouse_v1_publication",
        redisOptions,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 10,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        ackIntervalSeconds: 5,
        logLevel: "warn",
      });

      await runsReplicationService.start();

      const organization = await prisma.organization.create({
        data: {
          title: "test-multi-event-tx",
          slug: "test-multi-event-tx",
        },
      });

      const project = await prisma.project.create({
        data: {
          name: "test-multi-event-tx",
          slug: "test-multi-event-tx",
          organizationId: organization.id,
          externalRef: "test-multi-event-tx",
        },
      });

      const runtimeEnvironment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "test-multi-event-tx",
          type: "DEVELOPMENT",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "test-multi-event-tx",
          pkApiKey: "test-multi-event-tx",
          shortcode: "test-multi-event-tx",
        },
      });

      // Start a transaction
      const [run1, run2] = await prisma.$transaction(async (tx) => {
        const run1 = await tx.taskRun.create({
          data: {
            friendlyId: `run_multi_event_1_${Date.now()}`,
            taskIdentifier: "my-task-multi-event-1",
            payload: JSON.stringify({ multi: 1 }),
            payloadType: "application/json",
            traceId: `multi-1-${Date.now()}`,
            spanId: `multi-1-${Date.now()}`,
            queue: "test-multi-event-tx",
            runtimeEnvironmentId: runtimeEnvironment.id,
            projectId: project.id,
            organizationId: organization.id,
            environmentType: "DEVELOPMENT",
            engine: "V2",
            status: "PENDING",
            attemptNumber: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });
        const run2 = await tx.taskRun.create({
          data: {
            friendlyId: `run_multi_event_2_${Date.now()}`,
            taskIdentifier: "my-task-multi-event-2",
            payload: JSON.stringify({ multi: 2 }),
            payloadType: "application/json",
            traceId: `multi-2-${Date.now()}`,
            spanId: `multi-2-${Date.now()}`,
            queue: "test-multi-event-tx",
            runtimeEnvironmentId: runtimeEnvironment.id,
            projectId: project.id,
            organizationId: organization.id,
            environmentType: "DEVELOPMENT",
            engine: "V2",
            status: "PENDING",
            attemptNumber: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });
        await tx.taskRun.update({
          where: { id: run1.id },
          data: { status: "COMPLETED_SUCCESSFULLY" },
        });

        return [run1, run2];
      });

      // Query ClickHouse for both runs using FINAL
      const queryRuns = clickhouse.reader.query({
        name: "runs-replication-multi-event-tx",
        query: `SELECT * FROM trigger_dev.task_runs_v2 FINAL WHERE run_id IN ({run_id_1:String}, {run_id_2:String})`,
        schema: z.any(),
        params: z.object({ run_id_1: z.string(), run_id_2: z.string() }),
      });

      const result = await vi.waitFor(
        async () => {
          const [queryError, rows] = await queryRuns({ run_id_1: run1.id, run_id_2: run2.id });
          expect(queryError).toBeNull();
          expect(rows?.length).toBe(2);

          return rows;
        },
        { timeout: 30_000, interval: 250 }
      );
      const run1Result = result?.find((r: any) => r.run_id === run1.id);
      const run2Result = result?.find((r: any) => r.run_id === run2.id);
      expect(run1Result).toBeDefined();
      expect(run1Result).toEqual(
        expect.objectContaining({ run_id: run1.id, status: "COMPLETED_SUCCESSFULLY" })
      );
      expect(run2Result).toBeDefined();
      expect(run2Result).toEqual(expect.objectContaining({ run_id: run2.id }));

      await runsReplicationService.stop();
    }
  );
  // Catches: the 1s ack loop re-acking an older commit LSN after a keepalive ack, which moves
  // pg_stat_replication flush_lsn backwards and inflates reported lag on an idle database.
  replicationContainerTest(
    "never acknowledges an older commit LSN after a keepalive acknowledgement",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-keepalive-ack",
        logLevel: "warn",
      });

      const slotName = "task_runs_keepalive_ack_v1";
      const runsReplicationService = new RunsReplicationService({
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        pgConnectionUrl: withShortWalSenderTimeout(postgresContainer.getConnectionUri()),
        serviceName: "runs-replication-keepalive-ack",
        slotName,
        publicationName: "task_runs_keepalive_ack_v1_publication",
        redisOptions,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 1,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        logLevel: "warn",
      });

      await runsReplicationService.start();
      try {
        const organization = await prisma.organization.create({
          data: { title: "keepalive-ack", slug: "keepalive-ack" },
        });
        const project = await prisma.project.create({
          data: {
            name: "keepalive-ack",
            slug: "keepalive-ack",
            organizationId: organization.id,
            externalRef: "keepalive-ack",
          },
        });
        const runtimeEnvironment = await prisma.runtimeEnvironment.create({
          data: {
            slug: "keepalive-ack",
            type: "DEVELOPMENT",
            projectId: project.id,
            organizationId: organization.id,
            apiKey: "keepalive-ack",
            pkApiKey: "keepalive-ack",
            shortcode: "keepalive-ack",
          },
        });
        await prisma.taskRun.create({
          data: {
            friendlyId: "run_keepalive_ack",
            taskIdentifier: "my-task",
            payload: "{}",
            payloadType: "application/json",
            traceId: "keepalive-ack",
            spanId: "keepalive-ack",
            queue: "keepalive-ack",
            runtimeEnvironmentId: runtimeEnvironment.id,
            projectId: project.id,
            organizationId: organization.id,
            environmentType: "DEVELOPMENT",
            engine: "V2",
            status: "PENDING",
          },
        });

        await expectFlushLsnHoldsPastIdleWal(prisma, slotName);
      } finally {
        await runsReplicationService.stop();
      }
    }
  );

  // Catches: a flush that sends one organisation's rows to another organisation's ClickHouse, lets
  // one failing client stop the other's rows, or counts a failed flush as a success; metrics that
  // gain or lose the source label.
  // Then: an acknowledgement that waits for the batch to land, or a dropped batch delivered again.
  replicationContainerTest(
    "routes a flush per organisation, drops the failed group, still acknowledges past it, and never redelivers it",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-routing",
        logLevel: "warn",
      });
      const refused = new ClickHouse({
        url: "http://127.0.0.1:1",
        name: "runs-replication-routing-refused",
        logLevel: "error",
      });

      const envR = await seedOrgEnvironment(prisma, "routing-r");
      const envU = await seedOrgEnvironment(prisma, "routing-u");

      const slotName = "task_runs_routing_v1";
      const publicationName = "task_runs_routing_v1_publication";
      const metricsHelper = createInMemoryMetrics();

      const commits: Array<{ runIds: string[]; commitEndLsn: string | null }> = [];
      let openRunIds: string[] = [];

      const buildService = (routes: Map<string, ClickHouse>, meter?: typeof metricsHelper.meter) =>
        new RunsReplicationService({
          clickhouseFactory: new OrgRoutingClickhouseFactory(routes),
          pgConnectionUrl: postgresContainer.getConnectionUri(),
          serviceName: "runs-replication-routing",
          slotName,
          publicationName,
          sources: [
            {
              id: "legacy",
              pgConnectionUrl: postgresContainer.getConnectionUri(),
              slotName,
              publicationName,
              originGeneration: 0,
            },
          ],
          redisOptions,
          maxFlushConcurrency: 1,
          flushIntervalMs: 100,
          flushBatchSize: 10,
          leaderLockTimeoutMs: 5000,
          leaderLockExtendIntervalMs: 1000,
          ackIntervalSeconds: 5,
          meter,
          logLevel: "error",
        });

      const first = buildService(
        new Map([
          [envR.organizationId, clickhouse],
          [envU.organizationId, refused],
        ]),
        metricsHelper.meter
      );
      first.events.on("message", ({ message }) => {
        if (message.tag === "begin") openRunIds = [];
        if (message.tag === "insert") openRunIds.push(message.new.id);
        if (message.tag === "commit") {
          commits.push({ runIds: openRunIds, commitEndLsn: message.commitEndLsn });
        }
      });

      let second: RunsReplicationService | undefined;

      try {
        await first.start();

        // The failing organisation's run comes first, so its group flushes before the healthy one.
        const [u1, r1] = await prisma.$transaction(async (tx) => [
          await tx.taskRun.create({ data: runData(envU, "u1") }),
          await tx.taskRun.create({ data: runData(envR, "r1") }),
        ]);

        await vi.waitFor(
          async () => {
            expect(await isVisible(clickhouse, r1.id)).toBe(true);
            expect(
              await counterValue(
                metricsHelper,
                "runs_replication.batches_flushed",
                "success",
                false
              )
            ).toBe(1);
            // The payload writer inserts async with wait_for_async_insert 0: buffered, not landed.
            const [payloadError, payloads] = await payloadQuery(clickhouse)({ run_id: r1.id });
            expect(payloadError).toBeNull();
            expect(payloads).toEqual([{ run_id: r1.id }]);
          },
          { timeout: 30_000, interval: 250 }
        );

        expect(await isVisible(clickhouse, u1.id)).toBe(false);
        const [u1PayloadError, u1Payloads] = await payloadQuery(clickhouse)({ run_id: u1.id });
        expect(u1PayloadError).toBeNull();
        expect(u1Payloads).toEqual([]);

        // Recorded on base: a refused connection is retried, each try counted.
        expect({
          task_runs: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "task_runs"
          ),
          payloads: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "payloads"
          ),
          failedFlushes: await counterValue(
            metricsHelper,
            "runs_replication.batches_flushed",
            "success",
            false
          ),
          successfulFlushes: await counterValue(
            metricsHelper,
            "runs_replication.batches_flushed",
            "success",
            true
          ),
        }).toEqual({ task_runs: 3, payloads: 3, failedFlushes: 1, successfulFlushes: 0 });

        // The position passes the dropped batch's transaction within 10s, before any later run
        // lands and before the ~30s server keepalive could acknowledge it for the service.
        const u1Commit = commits.find((c) => c.runIds.includes(u1.id));
        expect(u1Commit?.commitEndLsn).toBeTruthy();
        const deadline = Date.now() + 10_000;
        let acknowledged = false;
        while (!acknowledged && Date.now() < deadline) {
          const rows = await prisma.$queryRaw<{ reached: boolean }[]>`
            SELECT confirmed_flush_lsn >= ${u1Commit!.commitEndLsn}::pg_lsn AS reached
            FROM pg_replication_slots WHERE slot_name = ${slotName}`;
          acknowledged = rows[0]?.reached === true;
          if (!acknowledged) await setTimeout(100);
        }
        expect(acknowledged, "confirmed_flush_lsn reached the dropped transaction").toBe(true);

        const r2 = await prisma.taskRun.create({ data: runData(envR, "r2") });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, r2.id)).toBe(true), {
          timeout: 30_000,
          interval: 250,
        });

        const lagPoints = await metricPoints(metricsHelper, "runs_replication.replication_lag_ms");
        expect(lagPoints.length).toBeGreaterThan(0);
        for (const point of lagPoints) {
          expect(point.attributes).toMatchObject({ source: "legacy", generation: 0 });
        }
        for (const name of [
          "runs_replication.batches_flushed",
          "runs_replication.insert_retries",
          "runs_replication.task_runs_inserted",
          "runs_replication.payloads_inserted",
          "runs_replication.events_processed",
        ]) {
          for (const point of await metricPoints(metricsHelper, name)) {
            expect(point.attributes, name).not.toHaveProperty("source");
          }
        }

        await first.shutdown();
        await first.stop();

        second = buildService(
          new Map([
            [envR.organizationId, clickhouse],
            [envU.organizationId, clickhouse],
          ])
        );
        await second.start();

        const marker = await prisma.taskRun.create({ data: runData(envR, "marker") });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, marker.id)).toBe(true), {
          timeout: 30_000,
          interval: 250,
        });
        expect(await isVisible(clickhouse, u1.id)).toBe(false);
      } finally {
        await first.stop();
        await second?.stop();
        await metricsHelper.shutdown();
      }
    }
  );

  // Catches: an authentication failure retried like a transient error, or its rows landing anyway.
  replicationContainerTest(
    "tries an insert that fails authentication once and lands nothing",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-auth",
        logLevel: "warn",
      });
      const wrongPasswordUrl = new URL(clickhouseContainer.getConnectionUrl());
      wrongPasswordUrl.password = "not-the-password";
      const wrongPassword = new ClickHouse({
        url: wrongPasswordUrl.toString(),
        name: "runs-replication-auth-wrong-password",
        logLevel: "error",
      });

      const envW = await seedOrgEnvironment(prisma, "auth-w");
      const metricsHelper = createInMemoryMetrics();

      const service = new RunsReplicationService({
        clickhouseFactory: new OrgRoutingClickhouseFactory(
          new Map([[envW.organizationId, wrongPassword]])
        ),
        pgConnectionUrl: postgresContainer.getConnectionUri(),
        serviceName: "runs-replication-auth",
        slotName: "task_runs_auth_v1",
        publicationName: "task_runs_auth_v1_publication",
        redisOptions,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 10,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        ackIntervalSeconds: 5,
        meter: metricsHelper.meter,
        logLevel: "error",
      });

      try {
        await service.start();

        const run = await prisma.taskRun.create({ data: runData(envW, "w1") });

        await vi.waitFor(
          async () =>
            expect(
              await counterValue(
                metricsHelper,
                "runs_replication.batches_flushed",
                "success",
                false
              )
            ).toBe(1),
          { timeout: 30_000, interval: 250 }
        );

        // Recorded on base.
        expect({
          task_runs: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "task_runs"
          ),
          payloads: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "payloads"
          ),
        }).toEqual({ task_runs: 0, payloads: 0 });
        expect(await isVisible(clickhouse, run.id)).toBe(false);
      } finally {
        await service.stop();
        await metricsHelper.shutdown();
      }
    }
  );

  // Catches: an outcome on the wrong item, from the wrong group or table, or one per sorted row.
  replicationContainerTest(
    "reports each item's outcome from its group's two inserts, in batch order",
    async ({ clickhouseContainer, clickhouseClient, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-outcomes",
        logLevel: "warn",
      });
      const refused = new ClickHouse({
        url: "http://127.0.0.1:1",
        name: "runs-replication-outcomes-refused",
        logLevel: "error",
      });
      const wrongPasswordUrl = new URL(clickhouseContainer.getConnectionUrl());
      wrongPasswordUrl.password = "not-the-password";
      const wrongPassword = new ClickHouse({
        url: wrongPasswordUrl.toString(),
        name: "runs-replication-outcomes-wrong-password",
        logLevel: "error",
      });

      const envR = await seedOrgEnvironment(prisma, "outcomes-r");
      const envU = await seedOrgEnvironment(prisma, "outcomes-u");
      const envW = await seedOrgEnvironment(prisma, "outcomes-w");

      const service = new RunsReplicationService({
        clickhouseFactory: new OrgRoutingClickhouseFactory(
          new Map([
            [envR.organizationId, clickhouse],
            [envU.organizationId, refused],
            [envW.organizationId, wrongPassword],
          ])
        ),
        pgConnectionUrl: postgresContainer.getConnectionUri(),
        serviceName: "runs-replication-outcomes",
        slotName: "task_runs_outcomes_v1",
        publicationName: "task_runs_outcomes_v1_publication",
        redisOptions,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 10,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        ackIntervalSeconds: 5,
        logLevel: "error",
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      let renamed = false;
      try {
        await service.start();

        const [u1, r1, w1, r2, untyped] = await prisma.$transaction(async (tx) => [
          await tx.taskRun.create({ data: runData(envU, "u1") }),
          await tx.taskRun.create({ data: runData(envR, "r1") }),
          await tx.taskRun.create({ data: runData(envW, "w1") }),
          await tx.taskRun.create({ data: runData(envR, "r2") }),
          await tx.taskRun.create({ data: { ...runData(envR, "untyped"), environmentType: null } }),
        ]);

        const expected: Array<[string, FlushedRunOutcome]> = [
          [u1.id, sent("failed", "failed")],
          [r1.id, sent("returned", "returned")],
          [w1.id, sent("failed", "failed")],
          [r2.id, sent("returned", "returned")],
          [untyped.id, { kind: "skipped" }],
        ];
        for (const [runId, outcome] of expected) {
          expect(await waitForOutcome(settlements, runId, "insert"), runId).toEqual(outcome);
        }
        for (const run of [r1, r2]) {
          await vi.waitFor(
            async () => {
              expect(await isVisible(clickhouse, run.id)).toBe(true);
              const [payloadError, payloads] = await payloadQuery(clickhouse)({ run_id: run.id });
              expect(payloadError).toBeNull();
              expect(payloads).toEqual([{ run_id: run.id }]);
            },
            { timeout: 30_000, interval: 250 }
          );
        }
        expect(await isVisible(clickhouse, u1.id)).toBe(false);
        expect(await isVisible(clickhouse, w1.id)).toBe(false);

        await prisma.taskRun.update({ where: { id: r1.id }, data: { status: "EXECUTING" } });
        expect(await waitForOutcome(settlements, r1.id, "update")).toEqual(
          sent("returned", "none")
        );

        await clickhouseClient.command({
          query:
            "RENAME TABLE trigger_dev.raw_task_runs_payload_v1 TO trigger_dev.raw_task_runs_payload_v1_away",
        });
        renamed = true;
        // An insert and an update in one group whose payload insert fails: only the insert had a payload row.
        const [r3] = await prisma.$transaction(async (tx) => [
          await tx.taskRun.create({ data: runData(envR, "r3") }),
          await tx.taskRun.update({ where: { id: r2.id }, data: { status: "EXECUTING" } }),
        ]);
        expect(await waitForOutcome(settlements, r3.id, "insert")).toEqual(
          sent("returned", "failed")
        );
        expect(await waitForOutcome(settlements, r2.id, "update")).toEqual(
          sent("returned", "none")
        );
        const shared = settlements.find(
          (s) =>
            s.batch.some((i) => i.run.id === r3.id && i.event === "insert") &&
            s.batch.some((i) => i.run.id === r2.id && i.event === "update")
        );
        expect(shared, "the insert and the update flushed together").toBeDefined();
        await vi.waitFor(async () => expect(await isVisible(clickhouse, r3.id)).toBe(true), {
          timeout: 30_000,
          interval: 250,
        });

        expectEverySettlementHolds(settlements);
      } finally {
        if (renamed) {
          await clickhouseClient.command({
            query:
              "RENAME TABLE trigger_dev.raw_task_runs_payload_v1_away TO trigger_dev.raw_task_runs_payload_v1",
          });
        }
        await service.stop();
      }
    }
  );

  // Catches: a throwing flush that reports nothing, or one no longer logged and dropped as failed.
  replicationContainerTest(
    "reports a flush that throws, and still logs and drops it",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-throws",
        logLevel: "warn",
      });
      const envR = await seedOrgEnvironment(prisma, "throws-r");
      const envX = await seedOrgEnvironment(prisma, "throws-x");

      const service = new RunsReplicationService({
        clickhouseFactory: new ThrowingClickhouseFactory(
          new Map([[envR.organizationId, clickhouse]]),
          envX.organizationId
        ),
        pgConnectionUrl: postgresContainer.getConnectionUri(),
        serviceName: "runs-replication-throws",
        slotName: "task_runs_throws_v1",
        publicationName: "task_runs_throws_v1_publication",
        redisOptions,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 10,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        ackIntervalSeconds: 5,
        logLevel: "error",
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));
      const logs: Record<string, unknown>[] = [];
      Logger.onLog = (log) => logs.push(log);

      try {
        await service.start();

        const x1 = await prisma.taskRun.create({ data: runData(envX, "x1") });
        const failed = await vi.waitFor(
          () => {
            const settlement = settlements.find((s) => s.batch.some((i) => i.run.id === x1.id));
            expect(settlement).toBeDefined();
            return settlement!;
          },
          { timeout: 30_000, interval: 100 }
        );
        expect(failed).not.toHaveProperty("outcomes");
        expect("error" in failed && failed.error.message).toBe(
          `no ClickHouse for organisation ${envX.organizationId}`
        );

        const r1 = await prisma.taskRun.create({ data: runData(envR, "r1") });
        expect(await waitForOutcome(settlements, r1.id, "insert")).toEqual(
          sent("returned", "returned")
        );
        await vi.waitFor(async () => expect(await isVisible(clickhouse, r1.id)).toBe(true), {
          timeout: 30_000,
          interval: 250,
        });

        const flushErrors = logs.filter(
          (l) => l.name === "ConcurrentFlushScheduler" && l.message === "flush_batch_error"
        );
        expect(flushErrors).toHaveLength(1);
        expect((flushErrors[0]!.error as { message: string }).message).toBe(
          `no ClickHouse for organisation ${envX.organizationId}`
        );
        expectEverySettlementHolds(settlements);
      } finally {
        Logger.onLog = undefined;
        await service.stop();
      }
    }
  );
});
