import { ClickHouse } from "@internal/clickhouse";
import { RunEngine } from "@internal/run-engine";
import type { RedisOptions } from "@internal/redis";
import { containerTestWithClickhouse, hasLocalRedisServer } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import { WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient, TaskRun } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 120_000 });

// The control-plane resolver caches the environment look-up only with the run-ops split on, which
// it reads from the env when it loads; pin it off so the statements below don't depend on the shell.
vi.hoisted(() => {
  for (const name of [
    "RUN_OPS_SPLIT_ENABLED",
    "RUN_OPS_DATABASE_URL",
    "RUN_OPS_LEGACY_DATABASE_URL",
    "RUN_OPS_SHARDS",
  ]) {
    delete process.env[name];
  }
});

// The page's own modules, each pointed at this test's containers: the database, the run store
// (Postgres and the active run store under the MemoryDB key), the run engine and ClickHouse.
const mocks = vi.hoisted(() => ({
  db: undefined as unknown as Record<string | symbol, unknown>,
  runStore: undefined as unknown as Record<string | symbol, unknown>,
  engine: undefined as unknown as Record<string | symbol, unknown>,
  clickhouse: undefined as unknown,
  proxy: (get: () => Record<string | symbol, unknown>) =>
    new Proxy(
      {},
      {
        get: (_, prop) => {
          const target = get();
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      }
    ),
}));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const db = mocks.proxy(() => mocks.db);
  return {
    ...actual,
    prisma: db,
    $replica: db,
    // Split reads on, as in production wherever MemoryDB is registered: the runs list hydrates from
    // the NEW leg, then probes the legacy replica for the ids it missed.
    runOpsNewReplicaClient: db,
    runOpsLegacyReplica: db,
    runOpsSplitReadEnabled: true,
  };
});
vi.mock("~/v3/runStore.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runStore: mocks.proxy(() => mocks.runStore),
}));
vi.mock("~/v3/runEngine.server", () => ({ engine: mocks.proxy(() => mocks.engine) }));
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: { getClickhouseForOrganization: async () => mocks.clickhouse },
}));

import { loader } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.waitpoints.tokens.$waitpointParam/route";
import { organizationContext } from "~/services/organizationContext.server";
import { commitSession, getSession } from "~/services/sessionStorage.server";
import { insertTaskRunV2Rows } from "./helpers/apiRunListPresenterTestHelpers";
import { startMemoryDbLeg } from "./helpers/memoryDbLeg";
import { statementLog } from "./helpers/statementLog";

function buildEngine(prisma: PrismaClient, redisOptions: RedisOptions) {
  return new RunEngine({
    prisma,
    worker: {
      disabled: true,
      redis: redisOptions,
      workers: 1,
      tasksPerWorker: 10,
      pollIntervalMs: 100,
    },
    queue: { redis: redisOptions, masterQueueConsumersDisabled: true },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0005,
    },
    tracer: trace.getTracer("test", "0.0.0"),
  });
}

/**
 * A token in an environment of an organisation the user belongs to, a Postgres run and a run held
 * only in MemoryDB both blocked on it, with their runs list rows in ClickHouse. The page reads
 * through `db`, which the run store's Postgres legs use too. `load` sets the organisation's flags,
 * then runs the page's loader as a request does and answers the connected runs it lists.
 */
async function pageWithBlockedRuns(
  prisma: PrismaClient,
  db: PrismaClient,
  redisOptions: RedisOptions,
  clickhouseUrl: string
) {
  mocks.db = db as unknown as Record<string | symbol, unknown>;
  const engine = buildEngine(db, redisOptions);
  mocks.engine = engine as unknown as Record<string | symbol, unknown>;
  const clickhouse = new ClickHouse({ url: clickhouseUrl, name: "waitpoint-token-page" });
  mocks.clickhouse = clickhouse;
  let leg: Awaited<ReturnType<typeof startMemoryDbLeg>> | undefined;
  const stop = async () => {
    await leg?.stop();
    await engine.quit();
    await clickhouse.close();
  };

  try {
    leg = await startMemoryDbLeg(db);
    mocks.runStore = leg.store as unknown as Record<string | symbol, unknown>;
    const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
      slug: "prod",
    });
    const own = { id: environment.id, projectId: project.id, organizationId: organization.id };
    const { id: waitpointId, friendlyId } = WaitpointId.generate();
    await prisma.waitpoint.create({
      data: {
        id: waitpointId,
        friendlyId,
        type: "MANUAL",
        status: "PENDING",
        idempotencyKey: waitpointId,
        userProvidedIdempotencyKey: false,
        environmentId: own.id,
        projectId: own.projectId,
      },
    });
    const postgresRun = await prisma.taskRun.create({
      data: {
        friendlyId: `run_${uniqueId("pg").replace(/-/g, "")}`,
        taskIdentifier: "my-task",
        payload: "{}",
        payloadType: "application/json",
        traceId: uniqueId("trace"),
        spanId: uniqueId("span"),
        queue: "task/my-task",
        runtimeEnvironmentId: own.id,
        environmentType: "PRODUCTION",
        projectId: own.projectId,
        organizationId: own.organizationId,
        status: "EXECUTING",
        engine: "V2",
      },
    });
    const memoryDbRun = await leg.createMemoryDbRun(own);
    for (const runId of [postgresRun.id, memoryDbRun.id]) {
      await leg.store.blockRunWithWaitpointEdges({
        runId,
        waitpointIds: [waitpointId],
        projectId: own.projectId,
      });
    }
    // The runs list's index rows, as replication writes them from each run's store.
    const memoryDbRow = await leg.store.findRun({ id: memoryDbRun.id });
    await insertTaskRunV2Rows(clickhouse, [postgresRun, memoryDbRow as TaskRun]);

    const session = await getSession();
    session.set("user", { userId: user.id });
    const cookie = (await commitSession(session)).split(";")[0]!;

    const load = async (featureFlags: unknown): Promise<string[]> => {
      await prisma.organization.update({
        where: { id: organization.id },
        data: { featureFlags: featureFlags as object },
      });
      // The tenant middleware opens each request's scope with an empty context.
      const response = await organizationContext.run({}, () =>
        loader({
          request: new Request(
            `http://localhost/orgs/${organization.slug}/projects/${project.slug}/env/prod/waitpoints/tokens/${friendlyId}`,
            { headers: { Cookie: cookie } }
          ),
          params: {
            organizationSlug: organization.slug,
            projectParam: project.slug,
            envParam: "prod",
            waitpointParam: friendlyId,
          },
          context: {},
        })
      );
      const { waitpoint } = (await response.json()) as {
        waitpoint: { connectedRuns: Array<{ friendlyId: string }> };
      };
      return waitpoint.connectedRuns.map((run) => run.friendlyId).sort();
    };

    return { postgresRun, memoryDbRun, lookups: leg.lookups, load, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * The statements the page's loader issues on the commit before the organisation context. Both
 * run-ops legs of the test's run store are on one database, so the read of the token's connected
 * runs, which asks both, appears twice. The environment is read twice too: by the loader, and by
 * the presenter's control-plane resolver, which caches it only with the run-ops split on.
 */
const PAGE_STATEMENTS = [
  "SELECT BackgroundWorkerTask",
  "SELECT BulkActionGroup",
  "SELECT OrgMember,Organization",
  "SELECT Organization",
  "SELECT Organization",
  "SELECT Project",
  "SELECT Project",
  "SELECT Project,Organization,OrgMember",
  "SELECT RuntimeEnvironment",
  "SELECT RuntimeEnvironment",
  "SELECT RuntimeEnvironment,Project,Organization,OrgMember",
  "SELECT TaskIdentifier",
  "SELECT TaskRun",
  "SELECT TaskRun",
  "SELECT User",
  "SELECT User",
  "SELECT Waitpoint",
  "SELECT _WaitpointRunConnections,TaskRun",
  "SELECT _WaitpointRunConnections,TaskRun",
];

describe("waitpoint token page loader", () => {
  // Catches: the waitpoint token page reading the runs blocked on a waitpoint with no environment in
  // context, so the gate never asks MemoryDB and a run held there is missing from the page; or the
  // gate asking MemoryDB with the run record flag off, or looking the organisation's flags up
  containerTestWithClickhouse.skipIf(!hasLocalRedisServer())(
    "lists a run held in MemoryDB and blocked on the token for an enrolled organisation only",
    async ({ prisma, redisOptions, clickhouseContainer }) => {
      const page = await pageWithBlockedRuns(
        prisma,
        prisma,
        redisOptions,
        clickhouseContainer.getConnectionUrl()
      );

      try {
        const outcomes = {
          enrolled: await page.load({ runResidencyEnabled: true, activeRunStoreEnabled: true }),
          "run record flag off": await page.load({
            runResidencyEnabled: true,
            activeRunStoreEnabled: false,
          }),
          plain: await page.load({}),
        };

        expect(outcomes).toEqual({
          enrolled: [page.postgresRun.friendlyId, page.memoryDbRun.friendlyId].sort(),
          "run record flag off": [page.postgresRun.friendlyId],
          plain: [page.postgresRun.friendlyId],
        });
        expect(page.lookups).toEqual([]);
      } finally {
        await page.stop();
      }
    }
  );

  // Catches: the page issuing a statement or a flag look-up it did not issue before the organisation
  // context, for a plain organisation or with the run record flag off
  containerTestWithClickhouse.skipIf(!hasLocalRedisServer())(
    "issues the same statements for a plain and a flag-off organisation",
    async ({ prisma, postgresContainer, redisOptions, clickhouseContainer }) => {
      const log = statementLog(postgresContainer.getConnectionUri());
      let page: Awaited<ReturnType<typeof pageWithBlockedRuns>> | undefined;

      try {
        page = await pageWithBlockedRuns(
          prisma,
          log.client,
          redisOptions,
          clickhouseContainer.getConnectionUrl()
        );
        await page.load({});
        await log.take();
        const outcomes = {
          plain: { runs: await page.load({}), statements: await log.take() },
          "run record flag off": {
            runs: await page.load({ runResidencyEnabled: true, activeRunStoreEnabled: false }),
            statements: await log.take(),
          },
        };

        const base = { runs: [page.postgresRun.friendlyId], statements: PAGE_STATEMENTS };
        expect(outcomes).toEqual({ plain: base, "run record flag off": base });
        expect(page.lookups).toEqual([]);
      } finally {
        await page?.stop();
        await log.client.$disconnect();
      }
    }
  );
});
