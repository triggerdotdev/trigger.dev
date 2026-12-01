import { ClickHouse } from "@internal/clickhouse";
import { createRedisClient, type RedisClient, type RedisOptions } from "@internal/redis";
import { ClickhouseFeedStore, pendingChangeKey } from "@internal/run-store";
import { createPostgresContainer, replicationContainerTest } from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { type PrismaClient, type TaskRun } from "@trigger.dev/database";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { Client, Pool } from "pg";
import { z } from "zod";
import {
  RunsReplicationService,
  type RunsReplicationServiceEvents,
  type RunsReplicationServiceOptions,
  type RunsReplicationServiceSource,
} from "~/services/runsReplicationService.server";
import { applyArchiveChange, createStandInArchive } from "./utils/standInArchive";
import { StandInOutflow } from "./utils/standInOutflow";
import { StandInRunWriter } from "./utils/standInRunWriter";
import { TestReplicationClickhouseFactory } from "./utils/testReplicationClickhouseFactory";
import { createInMemoryMetrics } from "./utils/tracing";

vi.setConfig({ testTimeout: 120_000 });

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

type Env = Awaited<ReturnType<typeof seedOrgEnvironment>>;

function runData(env: Env, name: string) {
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
    name: "runs-replication-archive-visible",
    query:
      "SELECT run_id FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.object({ run_id: z.string() }),
    params: z.object({ run_id: z.string() }),
  });
}

function payloadQuery(clickhouse: ClickHouse) {
  return clickhouse.reader.query({
    name: "runs-replication-archive-payload",
    query:
      "SELECT run_id, payload FROM trigger_dev.raw_task_runs_payload_v1 WHERE run_id = {run_id:String}",
    schema: z.object({ run_id: z.string(), payload: z.unknown() }),
    params: z.object({ run_id: z.string() }),
  });
}

async function isVisible(clickhouse: ClickHouse, runId: string) {
  const [error, rows] = await visibleRunQuery(clickhouse)({ run_id: runId });
  expect(error).toBeNull();
  return (rows?.length ?? 0) > 0;
}

function buildService(
  redisOptions: RedisOptions,
  sources: RunsReplicationServiceSource[],
  overrides: Partial<RunsReplicationServiceOptions> &
    Pick<RunsReplicationServiceOptions, "clickhouseFactory">
) {
  return new RunsReplicationService({
    serviceName: "runs-replication-archive",
    pgConnectionUrl: "postgres://unused",
    slotName: "unused",
    publicationName: "unused",
    redisOptions,
    sources,
    maxFlushConcurrency: 1,
    flushIntervalMs: 100,
    flushBatchSize: 10,
    leaderLockTimeoutMs: 5000,
    leaderLockExtendIntervalMs: 1000,
    ackIntervalSeconds: 5,
    logLevel: "warn",
    ...overrides,
  });
}

/** The MemoryDB source on a client, with the stand-in writer as its one read. */
function standInSource(redis: RedisClient) {
  const writer = new StandInRunWriter({ redis, overlapMs: 60_000 });
  const source: RunsReplicationServiceSource = {
    kind: "memorydb",
    id: "memorydb",
    originGeneration: 254,
    reader: writer,
    feedStore: new ClickhouseFeedStore(redis),
  };
  return { writer, source };
}

/** A run row from the fixture's Postgres, with ids no WAL source carries. */
async function standInRun(prisma: PrismaClient, env: Env, name: string): Promise<TaskRun> {
  const created = await prisma.taskRun.create({ data: runData(env, name) });
  const run = await prisma.taskRun.findUniqueOrThrow({ where: { id: created.id } });
  return { ...run, id: `${run.id}m`, friendlyId: `${run.friendlyId}_m` };
}

async function waitForSlotActive(
  db: PrismaClient | Pick<Pool, "query">,
  slotName: string,
  timeout = 30_000
) {
  const sql = "SELECT active FROM pg_replication_slots WHERE slot_name = $1";
  await vi.waitFor(
    async () => {
      const rows =
        "$queryRawUnsafe" in db
          ? await db.$queryRawUnsafe(sql, slotName)
          : (await db.query(sql, [slotName])).rows;
      expect(rows).toEqual([{ active: true }]);
    },
    { timeout, interval: 100 }
  );
}

function legacySource(url: string): RunsReplicationServiceSource {
  return {
    id: "legacy",
    pgConnectionUrl: url,
    slotName: "tr_legacy_v1",
    publicationName: "tr_legacy_v1_pub",
    originGeneration: 0,
  };
}

function archiveSource(url: string): RunsReplicationServiceSource {
  return {
    id: "archive",
    pgConnectionUrl: url,
    slotName: "tr_archive_v1",
    publicationName: "tr_archive_v1_pub",
    originGeneration: 255,
    table: "TaskRunArchive",
    publishViaPartitionRoot: true,
    outflowSequenceColumn: "changeSequence",
  };
}

/** A database that accepts connections and never answers, like one that has not replied to startup. */
async function stalledDatabase() {
  const sockets: net.Socket[] = [];
  let closed = 0;
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("close", () => closed++);
    socket.on("error", () => {});
    // Reads and never answers: a paused socket would not see the client's close.
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`,
    connections: () => sockets.length,
    closed: () => closed,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type Settlement = RunsReplicationServiceEvents["flushSettled"][0];
type Row = Record<string, unknown> & { version: string };

const generationOf = (version: string | bigint) => BigInt(version) >> 56n;
const WAIT = { timeout: 30_000, interval: 100 };

/** A Postgres 17 archive with the stand-in table. */
async function startArchive(network: Parameters<typeof createPostgresContainer>[0]) {
  const { url, container } = await createPostgresContainer(network, {
    imageTag: "docker.io/postgres:17",
  });
  await createStandInArchive(url);
  return { url, container };
}

/** The two writers, their outflows, the test's pool on the archive and the ClickHouse reads. */
function archiveHarness(clickhouse: ClickHouse, redis: RedisClient, archiveUrl: string) {
  const holding = new StandInRunWriter({ redis, overlapMs: 60_000 });
  const expiring = new StandInRunWriter({ redis, overlapMs: 1_000 });
  const holdingOutflow = new StandInOutflow({ archiveUrl, writer: holding });
  const expiringOutflow = new StandInOutflow({ archiveUrl, writer: expiring });
  const pool = new Pool({ connectionString: archiveUrl });

  const visibleRowsQuery = clickhouse.reader.query({
    name: "runs-replication-archive-rows",
    query:
      "SELECT *, toString(_version) AS version FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.record(z.string(), z.unknown()),
    params: z.object({ run_id: z.string() }),
  });
  const generationsQuery = clickhouse.reader.query({
    name: "runs-replication-archive-generations",
    query:
      "SELECT toUInt8(bitShiftRight(_version, 56)) AS g, count() AS n FROM trigger_dev.task_runs_v2 WHERE run_id = {run_id:String} GROUP BY g ORDER BY g",
    schema: z.object({ g: z.coerce.number(), n: z.coerce.number() }),
    params: z.object({ run_id: z.string() }),
  });
  const errorGroupsQuery = clickhouse.reader.query({
    name: "runs-replication-archive-error-groups",
    query:
      "SELECT error_fingerprint, toString(sumMerge(occurrence_count)) AS occurrences, toString(uniqMerge(affected_task_versions)) AS versions, toString(sumMapMerge(status_distribution)) AS statuses FROM trigger_dev.errors_v1 WHERE organization_id = {org:String} GROUP BY error_fingerprint ORDER BY error_fingerprint",
    schema: z.object({
      error_fingerprint: z.string(),
      occurrences: z.string(),
      versions: z.string(),
      statuses: z.string(),
    }),
    params: z.object({ org: z.string() }),
  });
  const errorOccurrencesQuery = clickhouse.reader.query({
    name: "runs-replication-archive-error-occurrences",
    query:
      "SELECT error_fingerprint, task_version, toString(sum(count)) AS n FROM trigger_dev.error_occurrences_v1 WHERE organization_id = {org:String} GROUP BY error_fingerprint, task_version ORDER BY error_fingerprint, task_version",
    schema: z.object({ error_fingerprint: z.string(), task_version: z.string(), n: z.string() }),
    params: z.object({ org: z.string() }),
  });

  async function read<T>(result: Promise<[unknown, T[] | null]>) {
    const [error, rows] = await result;
    expect(error).toBeNull();
    return rows ?? [];
  }

  const h = {
    holding,
    pool,
    holdingOutflow,
    async visibleRows(runId: string) {
      return (await read(visibleRowsQuery({ run_id: runId }))) as Row[];
    },
    /** Waits until the run has exactly one visible row that passes `check`, and returns it. */
    async waitForRow(runId: string, check: (row: Row) => void = () => {}) {
      return await vi.waitFor(async () => {
        const rows = await h.visibleRows(runId);
        expect(rows).toHaveLength(1);
        check(rows[0]);
        return rows[0];
      }, WAIT);
    },
    async generations(runId: string) {
      return (await read(generationsQuery({ run_id: runId }))).map((r) => r.g);
    },
    async payloadCount(runId: string) {
      return (await read(payloadQuery(clickhouse)({ run_id: runId }))).length;
    },
    async errorViews(org: string) {
      return {
        groups: await read(errorGroupsQuery({ org })),
        occurrences: await read(errorOccurrencesQuery({ org })),
      };
    },
    async copyWhenClear(outflow: StandInOutflow, runId: string) {
      await vi.waitFor(
        async () => expect(await redis.exists(pendingChangeKey(runId))).toBe(0),
        WAIT
      );
      expect(await outflow.copy(runId)).toBe("started");
    },
    async moveAndExpire(runId: string) {
      await h.copyWhenClear(expiringOutflow, runId);
      await vi.waitFor(async () => expect(await holding.readRun(runId)).toBeUndefined(), WAIT);
    },
    /** A stand-in run created already completed, in its final status. */
    async createdFinal(prisma: PrismaClient, env: Env, name: string, patch: Partial<TaskRun> = {}) {
      const run: TaskRun = {
        ...(await standInRun(prisma, env, name)),
        status: "COMPLETED_SUCCESSFULLY",
        completedAt: new Date(),
        ...patch,
      };
      expect(await holding.create(run)).toBe(1n);
      return run;
    },
    /** An archive change to the fence run, waited for: every row change before it has been read. */
    async fence(fenceId: string) {
      const tag = await applyArchiveChange(pool, fenceId, "tag");
      await h.waitForRow(fenceId, (row) => expect(row.tags).toContain(tag));
    },
    async close() {
      await holdingOutflow.close();
      await expiringOutflow.close();
      await pool.end();
    },
  };
  return h;
}

async function writeState(writer: StandInRunWriter, state: TaskRun, patch: Partial<TaskRun>) {
  const next = { ...state, ...patch, updatedAt: new Date(state.updatedAt.getTime() + 1_000) };
  const seq = await writer.write(next);
  if (seq === "missing") throw new Error(`no stand-in record for ${state.id}`);
  return next;
}

/** The service's `events_processed` count, summed over event types, from the latest export. */
async function eventsProcessed(metrics: ReturnType<typeof createInMemoryMetrics>) {
  let total = 0;
  for (const resourceMetrics of (await metrics.getMetrics()).slice(-1)) {
    for (const scopeMetrics of resourceMetrics.scopeMetrics) {
      for (const metric of scopeMetrics.metrics) {
        if (metric.descriptor.name !== "runs_replication.events_processed") continue;
        for (const point of metric.dataPoints) total += Number(point.value);
      }
    }
  }
  return total;
}

function newClickhouse(url: string, name: string) {
  return new ClickHouse({ url, name, logLevel: "warn" });
}

describe("RunsReplicationService (part 13) - archive source", () => {
  // Catches: the outflow's insert or sequence-raising update carried as a version of the run, a
  // discard applied to today's sources, and a publication not made through the partition root.
  replicationContainerTest(
    "does not carry the outflow's copies and counts a copied failed run as its counterpart",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma, network }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const archive = await startArchive(network);
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-copied");
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const h = archiveHarness(clickhouse, redis, archive.url);
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri()), source, archiveSource(archive.url)],
        { clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse) }
      );

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_legacy_v1");
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const e = await seedOrgEnvironment(prisma, "archive-copied-e");
        const p = await seedOrgEnvironment(prisma, "archive-copied-p");

        const fence = await h.createdFinal(prisma, e, "copied-fence");
        await h.waitForRow(fence.id);
        await h.moveAndExpire(fence.id);

        const afterStep = async (occurrences?: string) => {
          await h.waitForRow(r0.id);
          expect(await h.generations(r0.id)).toEqual([254]);
          await vi.waitFor(async () => expect(await h.payloadCount(r0.id)).toBe(1), WAIT);
          await vi.waitFor(async () => {
            const [ofE, ofP] = [
              await h.errorViews(e.organizationId),
              await h.errorViews(p.organizationId),
            ];
            expect(ofE).toEqual(ofP);
            expect(ofE.groups.map((g) => g.occurrences)).toEqual(occurrences ? [occurrences] : []);
          }, WAIT);
        };

        // 1: created PENDING.
        const r0 = await standInRun(prisma, e, "copied-r");
        expect(await writer.create(r0)).toBe(1n);
        const c = await prisma.taskRun.create({ data: runData(p, "copied-c") });
        await h.waitForRow(r0.id, (row) => expect(row.status).toBe("PENDING"));
        await vi.waitFor(async () => expect(await isVisible(clickhouse, c.id)).toBe(true), WAIT);
        await afterStep();

        // 2: failed, with the same error on both.
        const failure = {
          status: "SYSTEM_FAILURE" as const,
          completedAt: new Date(),
          taskVersion: "20240101.1",
          error: {
            type: "BUILT_IN_ERROR",
            name: "Error",
            message: "copied failure",
            stackTrace: "Error: copied failure",
          },
        };
        const r1 = await writeState(writer, r0, failure);
        await prisma.taskRun.update({ where: { id: c.id }, data: failure });
        await h.waitForRow(r0.id, (row) => expect(row.status).toBe("SYSTEM_FAILURE"));
        await h.waitForRow(c.id, (row) => expect(row.status).toBe("SYSTEM_FAILURE"));
        await afterStep("1");

        // 3: the outflow's copy.
        await h.copyWhenClear(h.holdingOutflow, r0.id);
        await h.fence(fence.id);
        await afterStep("1");

        // 4: a tag on both, R's written during the overlap.
        await writeState(writer, r1, { runTags: [...r1.runTags, "copied-tag"] });
        await prisma.taskRun.update({
          where: { id: c.id },
          data: { runTags: { push: "copied-tag" } },
        });
        await h.waitForRow(r0.id, (row) => expect(row.tags).toContain("copied-tag"));
        await h.waitForRow(c.id, (row) => expect(row.tags).toContain("copied-tag"));
        await afterStep("2");

        // 5: the copy again, with its change sequence raised.
        await h.copyWhenClear(h.holdingOutflow, r0.id);
        const held = await h.pool.query(
          `SELECT "changeSequence"::text AS seq FROM "TaskRunArchive" WHERE "id" = $1`,
          [r0.id]
        );
        expect(held.rows).toEqual([{ seq: "3" }]);
        await h.fence(fence.id);
        await afterStep("2");

        const archivePublication = await h.pool.query(
          "SELECT pubviaroot FROM pg_publication WHERE pubname = 'tr_archive_v1_pub'"
        );
        expect(archivePublication.rows).toEqual([{ pubviaroot: true }]);
        const archiveTables = await h.pool.query(
          "SELECT tablename FROM pg_publication_tables WHERE pubname = 'tr_archive_v1_pub'"
        );
        expect(archiveTables.rows).toEqual([{ tablename: "TaskRunArchive" }]);
        expect(
          await prisma.$queryRaw`SELECT pubviaroot FROM pg_publication WHERE pubname = 'tr_legacy_v1_pub'`
        ).toEqual([{ pubviaroot: false }]);
        expect(
          await prisma.$queryRaw`SELECT tablename FROM pg_publication_tables WHERE pubname = 'tr_legacy_v1_pub'`
        ).toEqual([{ tablename: "TaskRun" }]);
      } finally {
        await service.stop();
        await h.close();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: an outflow copy carried when the archive source reads it only after the run's
  // MemoryDB copy has expired, and an archive change after expiry not carried above MemoryDB.
  replicationContainerTest(
    "discards the outflow's copies read after the run's MemoryDB copy has expired, and carries a later change",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const archive = await startArchive(network);
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-late");
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const h = archiveHarness(clickhouse, redis, archive.url);
      const factory = { clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse) };
      const serviceA = buildService(redisOptions, [source], factory);
      const serviceB1 = buildService(redisOptions, [archiveSource(archive.url)], factory);
      const serviceB2 = buildService(redisOptions, [archiveSource(archive.url)], factory);

      try {
        await serviceA.start();
        await serviceB1.start();
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-late");
        const fence = await h.createdFinal(prisma, env, "late-fence");
        await h.waitForRow(fence.id);
        await h.moveAndExpire(fence.id);
        await serviceB1.stop();

        const r = await h.createdFinal(prisma, env, "late-r", {
          status: "SYSTEM_FAILURE",
          taskVersion: "20240101.1",
          error: { type: "BUILT_IN_ERROR", name: "Error", message: "late failure" },
        });
        await h.waitForRow(r.id);
        await h.copyWhenClear(h.holdingOutflow, r.id);
        await writeState(writer, r, { runTags: [...r.runTags, "late-tag"] });
        await h.waitForRow(r.id, (row) => expect(row.tags).toContain("late-tag"));
        await h.moveAndExpire(r.id);
        const errorsBefore = await vi.waitFor(async () => {
          const views = await h.errorViews(env.organizationId);
          expect(views.groups.map((g) => g.occurrences)).toEqual(["2"]);
          return views;
        }, WAIT);

        const fenceTag = await applyArchiveChange(h.pool, fence.id, "tag");
        await serviceB2.start();
        await h.waitForRow(fence.id, (row) => expect(row.tags).toContain(fenceTag));
        expect(await h.generations(r.id)).toEqual([254]);
        expect(await h.payloadCount(r.id)).toBe(1);
        expect(await h.errorViews(env.organizationId)).toEqual(errorsBefore);

        const rTag = await applyArchiveChange(h.pool, r.id, "tag");
        await h.waitForRow(r.id, (row) => {
          expect(row.tags).toContain(rTag);
          expect(generationOf(row.version)).toBe(255n);
        });
      } finally {
        await serviceA.stop();
        await serviceB1.stop();
        await serviceB2.stop();
        await h.close();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: the discard applied to a whole transaction, an update without its old row or a
  // delete dropped.
  replicationContainerTest(
    "applies the discard to each row change, not to its transaction, and feeds an update without its old row and a delete",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const archive = await startArchive(network);
      const clickhouse = newClickhouse(
        clickhouseContainer.getConnectionUrl(),
        "archive-per-change"
      );
      const redis = createRedisClient(redisOptions);
      const { source } = standInSource(redis);
      const h = archiveHarness(clickhouse, redis, archive.url);
      const service = buildService(redisOptions, [source, archiveSource(archive.url)], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        await service.start();
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-per-change");
        // A day earlier, so X's row is in another partition than Y's, which loses full replica identity.
        const x = await h.createdFinal(prisma, env, "per-change-x", {
          completedAt: new Date(Date.now() - 86_400_000),
        });
        const y = await h.createdFinal(prisma, env, "per-change-y");
        await h.waitForRow(x.id);
        await h.waitForRow(y.id);
        await h.moveAndExpire(x.id);
        await h.moveAndExpire(y.id);

        const client = await h.pool.connect();
        let tag: string;
        try {
          await client.query("BEGIN");
          await client.query(
            `UPDATE "TaskRunArchive" SET "changeSequence" = "changeSequence" + 1 WHERE "id" = $1`,
            [x.id]
          );
          tag = await applyArchiveChange(client, y.id, "tag");
          await client.query("COMMIT");
        } finally {
          client.release();
        }
        await h.waitForRow(y.id, (row) => {
          expect(row.tags).toContain(tag);
          expect(generationOf(row.version)).toBe(255n);
        });
        expect(await h.generations(x.id)).toEqual([254]);

        const { rows } = await h.pool.query<{ relname: string }>(
          `SELECT c.relname FROM "TaskRunArchive" a JOIN pg_class c ON c.oid = a.tableoid WHERE a."id" = $1`,
          [y.id]
        );
        await h.pool.query(`ALTER TABLE "${rows[0].relname}" REPLICA IDENTITY DEFAULT`);
        const second = await applyArchiveChange(h.pool, y.id, "tag");
        await h.waitForRow(y.id, (row) => {
          expect(row.tags).toContain(second);
          expect(generationOf(row.version)).toBe(255n);
        });

        await h.pool.query(`DELETE FROM "TaskRunArchive" WHERE "id" = $1`, [x.id]);
        await vi.waitFor(async () => {
          expect(await h.visibleRows(x.id)).toEqual([]);
          const landedDeletes = settlements.flatMap((s) =>
            "outcomes" in s
              ? s.batch.filter(
                  (item, i) =>
                    item.run.id === x.id &&
                    item.event === "delete" &&
                    s.outcomes[i].kind === "sent" &&
                    s.outcomes[i].taskRun === "returned"
                )
              : []
          );
          expect(landedDeletes.map((item) => generationOf(item._version))).toEqual([255n]);
        }, WAIT);
      } finally {
        await service.stop();
        await h.close();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: an archive change after expiry not carried, carried with columns lost (an unchanged
  // out-of-line error) or below a later MemoryDB version.
  replicationContainerTest(
    "carries each kind of change made in the archive after expiry, and a later MemoryDB version does not replace it",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const archive = await startArchive(network);
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-kinds");
      const redis = createRedisClient(redisOptions);
      const { source } = standInSource(redis);
      const h = archiveHarness(clickhouse, redis, archive.url);
      const service = buildService(redisOptions, [source, archiveSource(archive.url)], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-kinds");
        const r = await h.createdFinal(prisma, env, "kinds-r", {
          status: "SYSTEM_FAILURE",
          error: {
            type: "BUILT_IN_ERROR",
            name: "Error",
            message: randomBytes(5_000).toString("hex"),
          },
          idempotencyKey: "archive-key",
          idempotencyKeyExpiresAt: new Date(Date.now() + 3_600_000),
        });
        await h.waitForRow(r.id);
        await h.moveAndExpire(r.id);

        const expected = {
          tag: (prev: Row, value: string) => ({ tags: [...(prev.tags as string[]), value] }),
          metadata: () => ({}),
          idempotencyKeyClear: () => ({ idempotency_key: "" }),
          bulkAction: (prev: Row, value: string) => ({
            bulk_action_group_ids: [...(prev.bulk_action_group_ids as string[]), value],
          }),
        };
        let last: Row | undefined;
        for (const kind of ["tag", "metadata", "idempotencyKeyClear", "bulkAction"] as const) {
          const prev = (await h.visibleRows(r.id))[0];
          const value = await applyArchiveChange(h.pool, r.id, kind);
          const next = await h.waitForRow(r.id, (row) =>
            expect(row.version).not.toBe(prev.version)
          );
          expect(generationOf(next.version)).toBe(255n);
          const { updated_at: _p, _version: _pv, version: _pvs, ...prevRest } = prev;
          const { updated_at: _n, _version: _nv, version: _nvs, ...nextRest } = next;
          expect(nextRest).toEqual({ ...prevRest, ...expected[kind](prev, value) });
          last = next;
        }

        expect(await h.holding.create(r)).toBe(1n);
        await vi.waitFor(
          async () => expect(await redis.exists(pendingChangeKey(r.id))).toBe(0),
          WAIT
        );
        expect(await h.visibleRows(r.id)).toEqual([last]);
      } finally {
        await service.stop();
        await h.close();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: the position of a transaction whose every row change was discarded never
  // acknowledged, so the slot holds the archive's write-ahead log.
  replicationContainerTest(
    "acknowledges a transaction whose every row change it discards",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const archive = await startArchive(network);
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-ack");
      const redis = createRedisClient(redisOptions);
      const h = archiveHarness(clickhouse, redis, archive.url);
      const noKeepalive = new URL(archive.url);
      noKeepalive.searchParams.set("options", "-c wal_sender_timeout=0");
      const service = buildService(redisOptions, [archiveSource(noKeepalive.toString())], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-ack");
        const run = await h.createdFinal(prisma, env, "ack");

        let sawRun = false;
        let commitEndLsn: string | undefined;
        service.events.on("message", ({ message }) => {
          if (
            (message.tag === "insert" || message.tag === "update") &&
            message.relation.name === "TaskRunArchive" &&
            message.new.id === run.id
          ) {
            sawRun = true;
          } else if (message.tag === "commit" && sawRun && !commitEndLsn) {
            commitEndLsn = message.commitEndLsn ?? undefined;
          }
        });
        expect(await h.holdingOutflow.copy(run.id)).toBe("pending");
        await vi.waitFor(() => expect(commitEndLsn).toBeDefined(), WAIT);

        await vi.waitFor(
          async () => {
            const { rows } = await h.pool.query(
              "SELECT confirmed_flush_lsn >= $1::pg_lsn AS acknowledged FROM pg_replication_slots WHERE slot_name = 'tr_archive_v1'",
              [commitEndLsn]
            );
            expect(rows).toEqual([{ acknowledged: true }]);
          },
          { timeout: 10_000, interval: 100 }
        );
      } finally {
        await service.stop();
        await h.close();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: an archive that refuses connections at start failing the start or today's source,
  // and a refused archive source never resubscribed.
  replicationContainerTest(
    "starts and lands today's runs while the archive refuses connections, then carries the archive once it accepts them",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma, network }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const archive = await startArchive(network);
      const adminUrl = new URL(archive.url);
      adminUrl.pathname = "/postgres";
      const admin = new Client({ connectionString: adminUrl.toString() });
      await admin.connect();
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-refused");
      const redis = createRedisClient(redisOptions);
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri()), archiveSource(archive.url)],
        { clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse), logLevel: "error" }
      );
      let h: ReturnType<typeof archiveHarness> | undefined;

      try {
        const database = archive.container.getDatabase();
        await admin.query(`ALTER DATABASE "${database}" WITH ALLOW_CONNECTIONS false`);

        const startedAt = Date.now();
        await service.start();
        expect(Date.now() - startedAt).toBeLessThan(5_000);
        await waitForSlotActive(prisma, "tr_legacy_v1");
        const env = await seedOrgEnvironment(prisma, "archive-refused");
        const today = await prisma.taskRun.create({ data: runData(env, "refused-today") });
        await vi.waitFor(
          async () => expect(await isVisible(clickhouse, today.id)).toBe(true),
          WAIT
        );

        await admin.query(`ALTER DATABASE "${database}" WITH ALLOW_CONNECTIONS true`);
        await waitForSlotActive(admin, "tr_archive_v1", 60_000);

        h = archiveHarness(clickhouse, redis, archive.url);
        const run = await h.createdFinal(prisma, env, "refused-archived");
        expect(await h.holdingOutflow.copy(run.id)).toBe("pending");
        const tag = await applyArchiveChange(h.pool, run.id, "tag");
        await h.waitForRow(run.id, (row) => {
          expect(row.tags).toContain(tag);
          expect(generationOf(row.version)).toBe(255n);
        });
      } finally {
        await service.stop();
        await h?.close();
        await admin.end();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: the discard keyed on a fixed column name, on the partition-root option or on the
  // order of the sequences (9 to 10 as strings), and a discarded change logged or counted.
  replicationContainerTest(
    "discards the copies by the configured column without the partition-root option, and logs and counts nothing for them",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const { url, container } = await createPostgresContainer(network, {
        imageTag: "docker.io/postgres:17",
      });
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-column");
      const redis = createRedisClient(redisOptions);
      const h = archiveHarness(clickhouse, redis, url);
      const outflow = new StandInOutflow({
        archiveUrl: url,
        writer: h.holding,
        sequenceColumn: "copySequence",
      });
      const metrics = createInMemoryMetrics();
      const source: RunsReplicationServiceSource = {
        id: "archive",
        pgConnectionUrl: url,
        slotName: "tr_archive_v1",
        publicationName: "tr_archive_v1_pub",
        originGeneration: 255,
        table: "TaskRunArchive",
        outflowSequenceColumn: "copySequence",
      };
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        meter: metrics.meter,
        logLevel: "info",
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));
      const logs: Record<string, unknown>[] = [];

      try {
        // A plain table, so no partition root, with the sequence under another name.
        await h.pool.query(`CREATE TABLE "TaskRunArchive" (
          LIKE "TaskRun" INCLUDING DEFAULTS,
          "deleteAt" timestamp(3) NOT NULL,
          "copySequence" bigint NOT NULL,
          PRIMARY KEY ("id", "deleteAt"))`);
        await h.pool.query(`ALTER TABLE "TaskRunArchive" REPLICA IDENTITY FULL`);
        await service.start();
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-column");
        const fence = await h.createdFinal(prisma, env, "column-fence");
        let r = await h.createdFinal(prisma, env, "column-r");

        const processedBefore = await eventsProcessed(metrics);
        Logger.onLog = (log) => logs.push(log);
        expect(await outflow.copy(fence.id)).toBe("pending");
        expect(await outflow.copy(r.id)).toBe("pending");
        for (let i = 0; i < 8; i++) r = await writeState(h.holding, r, {});
        expect(await outflow.copy(r.id)).toBe("pending");
        r = await writeState(h.holding, r, {});
        expect(await outflow.copy(r.id)).toBe("pending");
        const held = await h.pool.query(
          `SELECT "copySequence"::text AS seq FROM "TaskRunArchive" WHERE "id" = $1`,
          [r.id]
        );
        expect(held.rows).toEqual([{ seq: "10" }]);

        await h.fence(fence.id);
        expect(await h.visibleRows(r.id)).toEqual([]);
        expect(settlements.flatMap((s) => s.batch).filter((i) => i.run.id === r.id)).toEqual([]);
        expect((await eventsProcessed(metrics)) - processedBefore).toBe(1);
        expect(logs.filter((l) => l.name === "RunsReplicationService")).toEqual([]);

        const tag = await applyArchiveChange(h.pool, r.id, "tag");
        await h.waitForRow(r.id, (row) => {
          expect(row.tags).toContain(tag);
          expect(generationOf(row.version)).toBe(255n);
        });
      } finally {
        Logger.onLog = undefined;
        await service.stop();
        await outflow.close();
        await h.close();
        await metrics.shutdown();
        await redis.quit();
        await container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: the insert discard or the start that tolerates a refused source keyed on the
  // partition-root option instead of the change-sequence column.
  replicationContainerTest(
    "feeds the inserts of a source read through the partition root without a change-sequence column, and starts it as today",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const archive = await startArchive(network);
      const adminUrl = new URL(archive.url);
      adminUrl.pathname = "/postgres";
      const admin = new Client({ connectionString: adminUrl.toString() });
      await admin.connect();
      const clickhouse = newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-root");
      const redis = createRedisClient(redisOptions);
      const source: RunsReplicationServiceSource = {
        id: "archive",
        pgConnectionUrl: archive.url,
        slotName: "tr_archive_v1",
        publicationName: "tr_archive_v1_pub",
        originGeneration: 255,
        table: "TaskRunArchive",
        publishViaPartitionRoot: true,
      };
      const factory = new TestReplicationClickhouseFactory(clickhouse);
      const refused = buildService(redisOptions, [source], {
        clickhouseFactory: factory,
        logLevel: "error",
      });
      const service = buildService(redisOptions, [source], { clickhouseFactory: factory });
      let h: ReturnType<typeof archiveHarness> | undefined;

      try {
        const database = archive.container.getDatabase();
        await admin.query(`ALTER DATABASE "${database}" WITH ALLOW_CONNECTIONS false`);
        const startError = await refused.start().then(
          () => undefined,
          (error: unknown) => error as { code?: string }
        );
        expect(startError?.code).toBe("55000");
        await refused.stop();
        await admin.query(`ALTER DATABASE "${database}" WITH ALLOW_CONNECTIONS true`);

        await service.start();
        h = archiveHarness(clickhouse, redis, archive.url);
        await waitForSlotActive(h.pool, "tr_archive_v1");
        const env = await seedOrgEnvironment(prisma, "archive-root");
        const run = await h.createdFinal(prisma, env, "root");
        expect(await h.holdingOutflow.copy(run.id)).toBe("pending");
        await h.waitForRow(run.id, (row) => expect(generationOf(row.version)).toBe(255n));
      } finally {
        await refused.stop();
        await service.stop();
        await h?.close();
        await admin.end();
        await redis.quit();
        await archive.container.stop({ timeout: 0 });
      }
    }
  );

  // Catches: a stop during the archive source's connect, in a service without a MemoryDB source,
  // that leaves its socket open, its timers running and its leader lock held.
  replicationContainerTest(
    "closes the archive source's connection, timers and lock on stop while its database has not answered",
    async ({ clickhouseContainer, redisOptions }) => {
      const database = await stalledDatabase();
      const redis = createRedisClient(redisOptions);
      const service = buildService(redisOptions, [archiveSource(database.url)], {
        clickhouseFactory: new TestReplicationClickhouseFactory(
          newClickhouse(clickhouseContainer.getConnectionUrl(), "archive-stalled")
        ),
        logLevel: "error",
      });
      const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
      const lockKeys = () => redis.keys("*tr_archive_v1");

      try {
        const timersBefore = timers();
        await service.start();
        await vi.waitFor(() => expect(database.connections()).toBe(1), {
          timeout: 10_000,
          interval: 50,
        });
        expect(await lockKeys()).toHaveLength(1);

        await service.stop();

        // Checked as soon as `stop()` resolves. The flush scheduler's interval is the one timer
        // `stop()` leaves.
        expect(timers()).toBeLessThanOrEqual(timersBefore + 1);
        expect(await lockKeys()).toEqual([]);
        await vi.waitFor(() => expect(database.closed()).toBe(1), { timeout: 5_000, interval: 50 });
      } finally {
        await service.stop();
        await database.close();
        await redis.quit();
      }
    }
  );
});
