import { ClickHouse } from "@internal/clickhouse";
import { createRedisClient, createRedisClusterClient } from "@internal/redis";
import { ClickhouseFeedStore, feedLeaseKey } from "@internal/run-store";
import type { RunStore } from "@internal/run-store";
import {
  createPostgresContainer,
  hasLocalRedisServer,
  postgresAndRedisTest,
  replicationContainerTest,
  startLocalRedisCluster,
} from "@internal/testcontainers";
import { PrismaClient } from "@trigger.dev/database";
import type { TaskRun } from "@trigger.dev/database";
import Redis from "ioredis";
import net from "node:net";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { RunsReplicationBootInputs } from "~/services/runsReplicationBootInputs.server";

// Settings, split mode, the ClickHouse registry's readiness, the database client and the admin
// check, set per test. Each mock forwards to the real module unless a test has set a value, so
// the file's other tests run against the real modules.
const overrides = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  splitEnabled: undefined as boolean | undefined,
  clickhouseIsReady: undefined as (() => Promise<boolean>) | undefined,
  db: undefined as unknown,
  bootInputs: undefined as RunsReplicationBootInputs | undefined,
  memoryDbRunStore: undefined as RunStore | undefined,
  clickhouseFor: undefined as
    | ((organizationId: string, clientType: string) => ClickHouse)
    | undefined,
}));

vi.mock("~/env.server", async (importOriginal) => {
  const actual = (await importOriginal()) as { env: Record<string, unknown> };
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get(target, prop) {
        if (typeof prop === "string" && Object.hasOwn(overrides.env, prop)) {
          return overrides.env[prop];
        }
        return (target as any)[prop];
      },
    }),
  };
});

vi.mock("~/v3/runOpsMigration/splitMode.server", async (importOriginal) => {
  const actual = (await importOriginal()) as { isSplitEnabled: () => Promise<boolean> };
  return {
    ...actual,
    isSplitEnabled: () =>
      overrides.splitEnabled === undefined
        ? actual.isSplitEnabled()
        : Promise.resolve(overrides.splitEnabled),
  };
});

vi.mock("~/services/runsReplicationBootInputs.server", async (importOriginal) => {
  const actual = (await importOriginal()) as {
    runsReplicationBootInputs: () => RunsReplicationBootInputs;
  };
  return {
    ...actual,
    runsReplicationBootInputs: () => overrides.bootInputs ?? actual.runsReplicationBootInputs(),
  };
});

vi.mock("~/v3/memoryDbRunStore.server", async (importOriginal) => {
  const actual = (await importOriginal()) as { memoryDbRunStore: () => RunStore | undefined };
  return {
    ...actual,
    memoryDbRunStore: () => overrides.memoryDbRunStore ?? actual.memoryDbRunStore(),
  };
});

vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", async (importOriginal) => {
  const actual = (await importOriginal()) as { clickhouseFactory: object };
  return {
    ...actual,
    clickhouseFactory: new Proxy(actual.clickhouseFactory, {
      get(target, prop) {
        if (prop === "isReady" && overrides.clickhouseIsReady) return overrides.clickhouseIsReady;
        if (prop === "getClickhouseForOrganizationSync" && overrides.clickhouseFor)
          return overrides.clickhouseFor;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
});

vi.mock("~/db.server", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const forward = (fallback: unknown) =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          const client = (overrides.db ?? fallback) as any;
          const value = client[prop];
          return typeof value === "function" ? value.bind(client) : value;
        },
      }
    );
  return { ...actual, prisma: forward(actual.prisma), $replica: forward(actual.$replica) };
});

vi.mock("~/services/personalAccessToken.server", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, requireAdminApiRequest: async () => ({ id: "user_admin", admin: true }) };
});
import type { ConfiguredSource } from "~/services/runsReplicationGlobal.server";
import {
  assertReplicationCoversMemoryDb,
  assertReplicationCoversSplit,
  buildReplicationSources,
  configuredReplicationSources,
  SplitReplicationMisconfiguredError,
} from "~/services/runsReplicationInstance.server";
import { RunsReplicationService } from "~/services/runsReplicationService.server";
import type { RunsReplicationServiceSource } from "~/services/runsReplicationService.server";
import { StandInRunWriter } from "./utils/standInRunWriter";
import { createInMemoryTracing } from "./utils/tracing";
import { TestReplicationClickhouseFactory } from "./utils/testReplicationClickhouseFactory";

vi.setConfig({ testTimeout: 90_000 });

describe("buildReplicationSources (pure)", () => {
  const baseArgs = {
    legacyUrl: "postgres://legacy",
    legacySlotName: "task_runs_to_clickhouse_v1",
    legacyPublicationName: "task_runs_to_clickhouse_v1_publication",
    legacyOriginGeneration: 0,
    newSlotName: "task_runs_to_clickhouse_v2",
    newPublicationName: "task_runs_to_clickhouse_v2_publication",
    newOriginGeneration: 1,
  };

  it("returns [legacy] when split is disabled", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: false,
      newUrl: "postgres://new",
      newSourceOverride: true,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0]).toEqual({
      id: "legacy",
      pgConnectionUrl: "postgres://legacy",
      slotName: "task_runs_to_clickhouse_v1",
      publicationName: "task_runs_to_clickhouse_v1_publication",
      originGeneration: 0,
    });
  });

  it("returns [legacy] when split is enabled but no new URL is set", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: undefined,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0].id).toBe("legacy");
  });

  it("returns [legacy] when split + new URL but the new source is explicitly disabled (escape hatch)", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
      newSourceOverride: false,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0].id).toBe("legacy");
  });

  it("returns [legacy(gen0), new(gen1)] with distinct slot/publication/generation when all gates pass", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
    });

    expect(sources).toHaveLength(2);
    expect(sources[0]).toEqual({
      id: "legacy",
      pgConnectionUrl: "postgres://legacy",
      slotName: "task_runs_to_clickhouse_v1",
      publicationName: "task_runs_to_clickhouse_v1_publication",
      originGeneration: 0,
    });
    expect(sources[1]).toEqual({
      id: "new",
      pgConnectionUrl: "postgres://new",
      slotName: "task_runs_to_clickhouse_v2",
      publicationName: "task_runs_to_clickhouse_v2_publication",
      originGeneration: 1,
    });

    // Distinctness invariants the service validates.
    expect(sources[0].slotName).not.toBe(sources[1].slotName);
    expect(sources[0].publicationName).not.toBe(sources[1].publicationName);
    expect(sources[0].originGeneration).not.toBe(sources[1].originGeneration);
  });

  it("returns [legacy, new] when split is enabled + new URL is set WITHOUT any RUN_REPLICATION_NEW_ENABLED override", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
    });

    expect(sources).toHaveLength(2);
    expect(sources[0].id).toBe("legacy");
    expect(sources[1]).toEqual({
      id: "new",
      pgConnectionUrl: "postgres://new",
      slotName: "task_runs_to_clickhouse_v2",
      publicationName: "task_runs_to_clickhouse_v2_publication",
      originGeneration: 1,
    });
  });

  it("treats newSourceOverride:false as an explicit escape hatch (force the new source off even under split)", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
      newSourceOverride: false,
    });

    expect(sources).toHaveLength(1);
    expect(sources[0].id).toBe("legacy");
  });

  it("new source pgConnectionUrl === the provided RUN_OPS_DATABASE_URL", () => {
    const runOpsUrl = "postgres://run-ops-dedicated";

    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: runOpsUrl,
    });

    expect(sources).toHaveLength(2);
    expect(sources[1]!.id).toBe("new");
    expect(sources[1]!.pgConnectionUrl).toBe(runOpsUrl);
  });
});

describe("assertReplicationCoversSplit (boot gate-coupling)", () => {
  const baseArgs = {
    legacyUrl: "postgres://legacy",
    legacySlotName: "task_runs_to_clickhouse_v1",
    legacyPublicationName: "task_runs_to_clickhouse_v1_publication",
    legacyOriginGeneration: 0,
    newSlotName: "task_runs_to_clickhouse_v2",
    newPublicationName: "task_runs_to_clickhouse_v2_publication",
    newOriginGeneration: 1,
  };

  it('throws when split is on but sources[] has no "new" source (the silent under-count)', () => {
    // Split on, but the new replication source is forced off — run-ops runs would not
    // reach ClickHouse. This is the exact misconfiguration the boot gate must refuse to boot with.
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
      newSourceOverride: false,
    });
    expect(sources.some((s) => s.id === "new")).toBe(false);

    expect(() => assertReplicationCoversSplit({ splitEnabled: true, sources })).toThrow(
      SplitReplicationMisconfiguredError
    );
  });

  it("throws when split is on but split has a new URL missing entirely", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: undefined,
    });

    expect(() => assertReplicationCoversSplit({ splitEnabled: true, sources })).toThrow(
      SplitReplicationMisconfiguredError
    );
  });

  it("does NOT throw when split is on and the new source is present", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: true,
      newUrl: "postgres://new",
    });
    expect(sources.some((s) => s.id === "new")).toBe(true);

    expect(() => assertReplicationCoversSplit({ splitEnabled: true, sources })).not.toThrow();
  });

  it("does NOT throw when split is off (legacy-only is the correct config)", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: false,
      newUrl: "postgres://new",
    });

    expect(() => assertReplicationCoversSplit({ splitEnabled: false, sources })).not.toThrow();
  });
});

describe("replication sources at N shards", () => {
  const baseArgs = {
    legacyUrl: "postgres://legacy",
    legacySlotName: "task_runs_to_clickhouse_v1",
    legacyPublicationName: "task_runs_to_clickhouse_v1_publication",
    legacyOriginGeneration: 0,
    newSlotName: "task_runs_to_clickhouse_v2",
    newPublicationName: "task_runs_to_clickhouse_v2_publication",
    newOriginGeneration: 1,
    splitEnabled: true,
    newUrl: "postgres://new",
  };

  const shardA = {
    key: "a",
    url: "postgres://shard-a",
    replication: {
      slotName: "task_runs_to_clickhouse_shard_a",
      publicationName: "task_runs_to_clickhouse_shard_a_publication",
      originGeneration: 2,
    },
  };
  const shardB = {
    key: "b",
    url: "postgres://shard-b",
    replication: {
      slotName: "task_runs_to_clickhouse_shard_b",
      publicationName: "task_runs_to_clickhouse_shard_b_publication",
      originGeneration: 3,
    },
  };

  it("appends nothing when no shard is configured", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [] });
    expect(sources.map((s) => s.id)).toEqual(["legacy", "new"]);
  });

  it("appends one source per shard, after legacy and new", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    expect(sources.map((s) => s.id)).toEqual(["legacy", "new", "shard-a", "shard-b"]);
    expect(sources[2]).toEqual({
      id: "shard-a",
      pgConnectionUrl: "postgres://shard-a",
      slotName: "task_runs_to_clickhouse_shard_a",
      publicationName: "task_runs_to_clickhouse_shard_a_publication",
      originGeneration: 2,
    });
  });

  it("appends no shard source when the new source is off, because split is the precondition", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      splitEnabled: false,
      shards: [shardA],
    });
    expect(sources.map((s) => s.id)).toEqual(["legacy"]);
  });

  it("throws when a shard that owns its database has no source", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources,
        shards: [{ key: "a" }],
      })
    ).toThrow(SplitReplicationMisconfiguredError);
  });

  it("names the uncovered shard in the message", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources,
        shards: [{ key: "a" }, { key: "b" }],
      })
    ).toThrow(/shard b/i);
  });

  it("does NOT throw when every shard has its own source", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources,
        shards: [{ key: "a" }, { key: "b" }],
      })
    ).not.toThrow();
  });

  it("does NOT require a source for an aliased shard, because its target's slot covers it", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources,
        shards: [{ key: "z", aliasOf: "new" }],
      })
    ).not.toThrow();
  });

  it("does NOT check shard coverage when split is off", () => {
    const sources = buildReplicationSources({ ...baseArgs, splitEnabled: false, shards: [] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: false,
        sources,
        shards: [{ key: "a" }],
      })
    ).not.toThrow();
  });

  // The catch site keys on `instanceof SplitReplicationMisconfiguredError` to reach
  // process.exit(1). A shard with no replication must reach the same exit.
  it("raises an error the existing exit path recognizes", () => {
    try {
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources: buildReplicationSources({ ...baseArgs, shards: [] }),
        shards: [{ key: "a" }],
      });
      expect.unreachable("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(SplitReplicationMisconfiguredError);
    }
  });

  // F1 class: the descriptor parser checks uniqueness AMONG shards only. It cannot see the
  // env-configured legacy and new sources, so a shard can collide with them. The service's own
  // check throws too late: the caller has already shut the bootstrap instance down, so the throw
  // leaves the process up with NO replication at all. These must fail at the fatal boot gate.
  it("throws when a shard's slot name collides with the gen-1 new slot", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [
        { ...shardA, replication: { ...shardA.replication, slotName: baseArgs.newSlotName } },
      ],
    });
    expect(() =>
      assertReplicationCoversSplit({ splitEnabled: true, sources, shards: [{ key: "a" }] })
    ).toThrow(SplitReplicationMisconfiguredError);
  });

  it("throws when a shard's origin generation collides with the gen-1 new generation", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      newOriginGeneration: 2,
      shards: [shardA],
    });
    expect(() =>
      assertReplicationCoversSplit({ splitEnabled: true, sources, shards: [{ key: "a" }] })
    ).toThrow(SplitReplicationMisconfiguredError);
  });

  it("throws when a shard's publication name collides with the legacy publication", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [
        {
          ...shardA,
          replication: { ...shardA.replication, publicationName: baseArgs.legacyPublicationName },
        },
      ],
    });
    expect(() =>
      assertReplicationCoversSplit({ splitEnabled: true, sources, shards: [{ key: "a" }] })
    ).toThrow(SplitReplicationMisconfiguredError);
  });

  it("names the colliding field in the message", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [
        { ...shardA, replication: { ...shardA.replication, slotName: baseArgs.newSlotName } },
      ],
    });
    expect(() =>
      assertReplicationCoversSplit({ splitEnabled: true, sources, shards: [{ key: "a" }] })
    ).toThrow(/slotName/);
  });

  it("does NOT throw when every shard's slot, publication and generation are its own", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources,
        shards: [{ key: "a" }, { key: "b" }],
      })
    ).not.toThrow();
  });

  // The service validates sources before it builds a single replication client, so this needs no
  // container. RunsReplicationService itself is untouched by this change: the check already exists.
  it("rejects two shards that share an origin generation, via the service's own check", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [shardA, { ...shardB, replication: { ...shardB.replication, originGeneration: 2 } }],
    });

    expect(
      () =>
        new RunsReplicationService({
          clickhouseFactory: new TestReplicationClickhouseFactory(
            new ClickHouse({ url: "http://127.0.0.1:1", name: "unused", logLevel: "warn" })
          ),
          serviceName: "runs-replication",
          pgConnectionUrl: "postgres://legacy",
          slotName: "unused",
          publicationName: "unused",
          redisOptions: { host: "127.0.0.1", port: 1 },
          sources,
          logLevel: "warn",
        })
    ).toThrow(/duplicate originGeneration/i);
  });

  const constructWith = (sources: ReturnType<typeof buildReplicationSources>) =>
    new RunsReplicationService({
      clickhouseFactory: new TestReplicationClickhouseFactory(
        new ClickHouse({ url: "http://127.0.0.1:1", name: "unused", logLevel: "warn" })
      ),
      serviceName: "runs-replication",
      pgConnectionUrl: "postgres://legacy",
      slotName: "unused",
      publicationName: "unused",
      redisOptions: { host: "127.0.0.1", port: 1 },
      sources,
      logLevel: "warn",
    });

  // Catches: two sources with one id building one client name and so one leader lock.
  it("rejects two sources that share an id, via the service's own check", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    expect(() => constructWith([sources[0]!, { ...sources[2]!, id: sources[0]!.id }])).toThrow(
      /duplicate source id/
    );
  });

  // Catches: two sources consuming one replication slot.
  it("rejects two sources that share a slot name, via the service's own check", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    expect(() =>
      constructWith([sources[0]!, { ...sources[2]!, slotName: sources[0]!.slotName }])
    ).toThrow(/duplicate slotName/);
  });

  // Catches: the service's own check refusing a shared publication, which the boot check (not
  // the service) is the one to refuse.
  it("constructs two sources that share only a publication name", () => {
    const sources = buildReplicationSources({ ...baseArgs, shards: [shardA, shardB] });
    const service = constructWith([
      sources[0]!,
      { ...sources[2]!, publicationName: sources[0]!.publicationName },
    ]);
    expect(service).toBeInstanceOf(RunsReplicationService);
  });
});

describe("RunsReplication new-source backfill origin generation (integration)", () => {
  replicationContainerTest(
    "backfill via the new source tags the ClickHouse row with the new origin generation (gen=1), not gen=0",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma, network }) => {
      const legacyUrl = postgresContainer.getConnectionUri();

      const { url: newUrl, container: pg17 } = await createPostgresContainer(network, {
        imageTag: "docker.io/postgres:17",
      });

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-backfill-gen",
        logLevel: "warn",
      });

      const NEW_ORIGIN_GENERATION = 1;

      const sources = buildReplicationSources({
        splitEnabled: true,
        legacyUrl,
        newUrl,
        newSourceOverride: true,
        legacySlotName: "tr_bf_legacy",
        legacyPublicationName: "tr_bf_legacy_pub",
        legacyOriginGeneration: 0,
        newSlotName: "tr_bf_new",
        newPublicationName: "tr_bf_new_pub",
        newOriginGeneration: NEW_ORIGIN_GENERATION,
      });

      const service = new RunsReplicationService({
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        serviceName: "runs-replication-backfill-gen",
        pgConnectionUrl: legacyUrl,
        slotName: "tr_bf_legacy",
        publicationName: "tr_bf_legacy_pub",
        redisOptions: { ...redisOptions, keyPrefix: "runs-replication-backfill-gen:" },
        sources,
        maxFlushConcurrency: 1,
        flushIntervalMs: 100,
        flushBatchSize: 10,
        leaderLockTimeoutMs: 5000,
        leaderLockExtendIntervalMs: 1000,
        ackIntervalSeconds: 5,
        logLevel: "warn",
      });

      // Create org/project/env/run on the legacy DB (the FK schema lives there).
      // This simulates a pre-existing run that was migrated to the dedicated DB.
      const organization = await prisma.organization.create({
        data: { title: "bf-gen", slug: "bf-gen" },
      });
      const project = await prisma.project.create({
        data: {
          name: "bf-gen",
          slug: "bf-gen",
          organizationId: organization.id,
          externalRef: "bf-gen",
        },
      });
      const runtimeEnvironment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "bf-gen",
          type: "DEVELOPMENT",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "bf-gen",
          pkApiKey: "bf-gen",
          shortcode: "bf-gen",
        },
      });

      const run = await prisma.taskRun.create({
        data: {
          friendlyId: `run_newdb_${Date.now()}`,
          taskIdentifier: "new-db-task",
          payload: JSON.stringify({ source: "dedicated-db" }),
          traceId: "bf-gen-trace",
          spanId: "bf-gen-span",
          queue: "bf-gen",
          runtimeEnvironmentId: runtimeEnvironment.id,
          projectId: project.id,
          organizationId: organization.id,
          environmentType: "DEVELOPMENT",
          engine: "V2",
          status: "COMPLETED_SUCCESSFULLY",
        },
      });

      try {
        // Backfill the run via the "new" source — must encode gen=1 in _version.
        await service.backfill([{ ...run, masterQueue: run.workerQueue ?? "main" }], "new");

        await setTimeout(500);

        const queryRuns = clickhouse.reader.query({
          name: "runs-replication-backfill-gen",
          query:
            "SELECT run_id, _version FROM trigger_dev.task_runs_v2 WHERE run_id = {run_id:String}",
          schema: z.object({ run_id: z.string(), _version: z.number() }),
          params: z.object({ run_id: z.string() }),
        });

        const [queryError, result] = await queryRuns({ run_id: run.id });

        expect(queryError).toBeNull();
        expect(result).toHaveLength(1);

        // Decode origin generation from _version: top 8 bits = gen (>> 56).
        const versionBigInt = BigInt(result![0]!._version);
        const originGen = Number(versionBigInt >> 56n);
        expect(originGen).toBe(NEW_ORIGIN_GENERATION);
      } finally {
        await pg17.stop({ timeout: 0 });
      }
    }
  );
});

describe("RunsReplication multi-source wiring (integration)", () => {
  replicationContainerTest(
    "both sources acquire their leader locks (two-leaders proof against the double-prefixed redlock key)",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma, network }) => {
      const legacyUrl = postgresContainer.getConnectionUri();

      const { url: newUrl, container: pg17 } = await createPostgresContainer(network, {
        imageTag: "docker.io/postgres:17",
      });

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication",
        logLevel: "warn",
      });

      const { tracer } = createInMemoryTracing();

      const sources = buildReplicationSources({
        splitEnabled: true,
        legacyUrl,
        newUrl,
        newSourceOverride: true,
        legacySlotName: "tr_legacy_wiring",
        legacyPublicationName: "tr_legacy_wiring_pub",
        legacyOriginGeneration: 0,
        newSlotName: "tr_new_wiring",
        newPublicationName: "tr_new_wiring_pub",
        newOriginGeneration: 1,
      });

      let service: RunsReplicationService | undefined;
      let probe: Redis | undefined;

      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);

        const newPrismaForAlter = new PrismaClient({ datasources: { db: { url: newUrl } } });
        try {
          await newPrismaForAlter.$executeRawUnsafe(
            `ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`
          );
        } finally {
          await newPrismaForAlter.$disconnect();
        }

        service = new RunsReplicationService({
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          serviceName: "runs-replication",
          pgConnectionUrl: legacyUrl,
          slotName: "tr_legacy_wiring",
          publicationName: "tr_legacy_wiring_pub",
          redisOptions: { ...redisOptions, keyPrefix: "runs-replication:" },
          sources,
          maxFlushConcurrency: 1,
          flushIntervalMs: 100,
          flushBatchSize: 1,
          leaderLockTimeoutMs: 5000,
          leaderLockExtendIntervalMs: 1000,
          ackIntervalSeconds: 5,
          tracer,
          logLevel: "warn",
        });

        await service.start();

        probe = new Redis(redisOptions);

        // Leader lock is keyed on the slot, so each source holds a distinct
        // slot-keyed lock (double-prefixed: connection keyPrefix + redlock resource).
        const legacyKey =
          "runs-replication:logical-replication-client:logical-replication-client:tr_legacy_wiring";
        const newKey =
          "runs-replication:logical-replication-client:logical-replication-client:tr_new_wiring";

        // Poll until BOTH sources have elected a leader instead of a flaky flat sleep.
        const readinessTimeoutMs = 15_000;
        const readinessPollIntervalMs = 100;
        const readinessDeadline = Date.now() + readinessTimeoutMs;

        let legacyLocked = 0;
        let newLocked = 0;

        while (Date.now() < readinessDeadline) {
          [legacyLocked, newLocked] = await Promise.all([
            probe.exists(legacyKey),
            probe.exists(newKey),
          ]);

          if (legacyLocked === 1 && newLocked === 1) {
            break;
          }

          await setTimeout(readinessPollIntervalMs);
        }

        expect(
          legacyLocked === 1 && newLocked === 1,
          `Both leader locks should be acquired within ${readinessTimeoutMs}ms ` +
            `(legacy=${legacyLocked}, new=${newLocked})`
        ).toBe(true);

        expect(await probe.exists(legacyKey)).toBe(1);
        expect(await probe.exists(newKey)).toBe(1);
      } finally {
        await service?.stop();
        await probe?.quit();
        await pg17.stop({ timeout: 0 });
      }
    }
  );
});

// Logical replication needs a session-mode connection, which a transaction pooler cannot serve.
// The app writer DSN is pooled in a real deployment, so a shard replication source must take the
// shard's DIRECT url. Getting this wrong throws inside service.start(), which is not a
// SplitReplicationMisconfiguredError, so the process stays up with every source down.
describe("shard replication uses the direct connection", () => {
  const baseArgs = {
    legacyUrl: "postgres://legacy",
    legacySlotName: "v1",
    legacyPublicationName: "v1_pub",
    legacyOriginGeneration: 0,
    newSlotName: "v2",
    newPublicationName: "v2_pub",
    newOriginGeneration: 1,
    splitEnabled: true,
    newUrl: "postgres://new",
  };
  const rep = { slotName: "sa", publicationName: "pa", originGeneration: 2 };

  it("prefers the shard's directUrl over its pooled url", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [
        {
          key: "a",
          url: "postgres://pooled:6432/shard_a",
          directUrl: "postgres://direct:5432/shard_a",
          replication: rep,
        },
      ],
    });
    const shard = sources.find((s) => s.id === "shard-a");
    expect(shard?.pgConnectionUrl).toBe("postgres://direct:5432/shard_a");
  });

  it("falls back to url when no directUrl is given", () => {
    const sources = buildReplicationSources({
      ...baseArgs,
      shards: [{ key: "a", url: "postgres://only-url/shard_a", replication: rep }],
    });
    const shard = sources.find((s) => s.id === "shard-a");
    expect(shard?.pgConnectionUrl).toBe("postgres://only-url/shard_a");
  });

  it("refuses the boot when a replicating shard declares no directUrl", () => {
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources: buildReplicationSources({
          ...baseArgs,
          shards: [{ key: "a", url: "postgres://u", replication: rep }],
        }),
        shards: [{ key: "a", hasDirectUrl: false }],
      })
    ).toThrow(SplitReplicationMisconfiguredError);
  });

  it("names the shard and the reason in that failure", () => {
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources: buildReplicationSources({
          ...baseArgs,
          shards: [{ key: "a", url: "postgres://u", replication: rep }],
        }),
        shards: [{ key: "a", hasDirectUrl: false }],
      })
    ).toThrow(/shard a.*directUrl|directUrl.*shard a/is);
  });

  it("does NOT refuse when the replicating shard declares a directUrl", () => {
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources: buildReplicationSources({
          ...baseArgs,
          shards: [{ key: "a", url: "postgres://u", directUrl: "postgres://d", replication: rep }],
        }),
        shards: [{ key: "a", hasDirectUrl: true }],
      })
    ).not.toThrow();
  });

  it("does NOT require a directUrl for an aliased shard", () => {
    expect(() =>
      assertReplicationCoversSplit({
        splitEnabled: true,
        sources: buildReplicationSources({ ...baseArgs, shards: [] }),
        shards: [{ key: "z", aliasOf: "new", hasDirectUrl: false }],
      })
    ).not.toThrow();
  });
});

describe("assertReplicationCoversMemoryDb (boot interlock)", () => {
  const shardA = {
    key: "a",
    url: "postgres://shard-a",
    directUrl: "postgres://shard-a-direct",
    replication: {
      slotName: "task_runs_to_clickhouse_shard_a",
      publicationName: "task_runs_to_clickhouse_shard_a_publication",
      originGeneration: 2,
    },
  };
  const sourcesFor = (splitEnabled: boolean) =>
    buildReplicationSources({
      legacyUrl: "postgres://legacy",
      legacySlotName: "task_runs_to_clickhouse_v1",
      legacyPublicationName: "task_runs_to_clickhouse_v1_publication",
      legacyOriginGeneration: 0,
      newSlotName: "task_runs_to_clickhouse_v2",
      newPublicationName: "task_runs_to_clickhouse_v2_publication",
      newOriginGeneration: 1,
      splitEnabled,
      newUrl: "postgres://new",
      shards: [shardA],
    });
  const configured = {
    enabled: true,
    hasMemoryDbRunStore: false,
    hasReader: true,
    connectionUrl: "redis://127.0.0.1:6379",
    insertStrategy: "insert" as "insert" | "insert_async",
    waitForAsyncInsert: false,
    originGeneration: 254,
    sources: sourcesFor(true),
  };
  type CheckArgs = Parameters<typeof assertReplicationCoversMemoryDb>[0];

  function refusal(args: Partial<CheckArgs>): Error {
    try {
      assertReplicationCoversMemoryDb({ ...configured, ...args });
    } catch (error) {
      return error as Error;
    }
    throw new Error(`no refusal for ${JSON.stringify(args)}`);
  }

  // Section 4's order: each case's fault, the error it gives, and what its message names.
  const cases: Array<{ fault: Partial<CheckArgs>; name: string; names: string[] }> = [
    {
      fault: { enabled: false, hasMemoryDbRunStore: true },
      name: "MemoryDbSourceMissingError",
      names: ["RUN_REPLICATION_MEMORYDB_ENABLED"],
    },
    {
      fault: { hasReader: false },
      name: "MemoryDbReaderMissingError",
      names: ["the active run record has not registered its store"],
    },
    {
      fault: { connectionUrl: undefined },
      name: "MemoryDbConnectionMissingError",
      names: ["RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL"],
    },
    {
      fault: { insertStrategy: "insert_async", waitForAsyncInsert: false },
      name: "MemoryDbAsyncInsertError",
      names: ["RUN_REPLICATION_INSERT_STRATEGY", "RUN_REPLICATION_WAIT_FOR_ASYNC_INSERT"],
    },
    {
      fault: { originGeneration: 256 },
      name: "MemoryDbOriginGenerationOutOfRangeError",
      names: ["RUN_REPLICATION_MEMORYDB_ORIGIN_GENERATION", "256", "outside 0 to 255"],
    },
    {
      fault: { originGeneration: 0 },
      name: "DuplicateReplicationIdentityError",
      names: ['same originGeneration "0"'],
    },
  ];

  // Catches: a MemoryDB misconfiguration that boots, an error the boot's exit does not recognise,
  // a check that depends on split mode, and the checks run in another order.
  it("refuses each MemoryDB misconfiguration, in order, whatever split mode says", () => {
    for (const splitEnabled of [false, true]) {
      const sources = sourcesFor(splitEnabled);
      expect(() => assertReplicationCoversMemoryDb({ ...configured, sources })).not.toThrow();
      cases.forEach((c, i) => {
        const error = refusal({ ...c.fault, sources });
        expect(error).toBeInstanceOf(SplitReplicationMisconfiguredError);
        expect(error.name).toBe(c.name);
        for (const named of c.names) expect(error.message).toContain(named);
        // With an earlier fault as well, the earlier one is thrown.
        for (const later of cases.slice(i + 1)) {
          expect(refusal({ ...later.fault, ...c.fault, sources }).name).toBe(c.name);
        }
      });
    }

    const notRedis = refusal({ connectionUrl: "http://127.0.0.1:6379" });
    expect(notRedis.name).toBe("MemoryDbConnectionMissingError");
    expect(notRedis.message).toContain("Snapshot endpoint must use redis:// or rediss://");
    const unparsable = refusal({ connectionUrl: "redis://feed:hunter2@[cluster" });
    expect(unparsable.name).toBe("MemoryDbConnectionMissingError");
    expect(unparsable.message).not.toContain("hunter2");
    expect(unparsable.cause).toBeUndefined();

    for (const originGeneration of [0, 1, 2]) {
      expect(refusal({ originGeneration }).message).toBe(
        `the runs-replication sources[] has two sources with the same originGeneration "${originGeneration}": ` +
          "two consumers on one WAL stream is a data race, and a shared origin generation defeats the " +
          "ClickHouse dedup tiebreak. Give every source its own slot, publication and origin generation."
      );
    }
    expect(refusal({ originGeneration: -1 }).name).toBe("MemoryDbOriginGenerationOutOfRangeError");
    for (const originGeneration of [0, 255]) {
      expect(() =>
        assertReplicationCoversMemoryDb({ ...configured, originGeneration, sources: [] })
      ).not.toThrow();
    }
    expect(() => assertReplicationCoversMemoryDb(configured)).not.toThrow();
    expect(() =>
      assertReplicationCoversMemoryDb({
        ...configured,
        enabled: false,
        hasReader: false,
        connectionUrl: undefined,
        insertStrategy: "insert_async",
        waitForAsyncInsert: false,
      })
    ).not.toThrow();
  });

  // Catches: a boot input that turns the source on or claims a MemoryDB store before another
  // project wires it, and a registry entry out of order or probed by slot.
  it("reads no MemoryDB input by default and registers the source after today's", async () => {
    const actual = await vi.importActual<{
      runsReplicationBootInputs: () => RunsReplicationBootInputs;
    }>("~/services/runsReplicationBootInputs.server");
    const inputs = actual.runsReplicationBootInputs();
    expect(inputs).toEqual({ hasMemoryDbRunStore: false });
    expect("memoryDbReader" in inputs).toBe(false);

    let leaseHeld = true;
    const feedStore = { isLeaseHeld: async () => leaseHeld } as unknown as ClickhouseFeedStore;
    const memorydb: RunsReplicationServiceSource = {
      kind: "memorydb",
      id: "memorydb",
      originGeneration: 254,
      reader: { readRunForFeed: async () => ({ kind: "noPendingChange" }) },
      feedStore,
    };
    const entries = configuredReplicationSources([...sourcesFor(true), memorydb]);
    expect(entries.map((e) => e.id)).toEqual(["legacy", "new", "shard-a", "memorydb"]);
    expect(entries.slice(0, 3)).toEqual(
      sourcesFor(true).map((s) => ({
        id: s.id,
        slotName: s.slotName,
        originGeneration: s.originGeneration,
      }))
    );
    const entry = entries[3] as Extract<ConfiguredSource, { kind: "memorydb" }>;
    expect(entry).toEqual({
      kind: "memorydb",
      id: "memorydb",
      originGeneration: 254,
      isLeader: expect.any(Function),
    });
    expect("slotName" in entry).toBe(false);
    expect(await entry.isLeader()).toBe(true);
    leaseHeld = false;
    expect(await entry.isLeader()).toBe(false);
  });

  // Catches: a boot that reads the feed from anything but the MemoryDB place's store, or that claims
  // a store (or carries a reader key) where the place builds none.
  it("reads the MemoryDB place's store as the feed's reader where the place builds one", async () => {
    const actual = await vi.importActual<{
      runsReplicationBootInputs: () => RunsReplicationBootInputs;
    }>("~/services/runsReplicationBootInputs.server");
    const place = await import("~/v3/memoryDbRunStore.server");
    const configured = {
      RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "1",
      RUN_OPS_SPLIT_ENABLED: true,
      // Nothing listens here; building the store opens no connection.
      RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: "redis://127.0.0.1:1",
      RUN_OPS_DATABASE_URL: "postgresql://runops.invalid/new",
      RUN_OPS_LEGACY_DATABASE_URL: "postgresql://runops.invalid/legacy",
    };
    try {
      overrides.env = configured;
      const inputs = actual.runsReplicationBootInputs();
      const store = place.memoryDbRunStore();
      expect(store).toBeDefined();
      expect(inputs.hasMemoryDbRunStore).toBe(true);
      expect(inputs.memoryDbReader).toBe(store);
      delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;

      // The first two are the deployed replication tasks' settings without the opt-in: their boot
      // must see no store, so the interlock does not stop PostgreSQL CDC.
      for (const missing of [
        { RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "0" },
        { RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: undefined },
        { RUN_OPS_SPLIT_ENABLED: false },
        { RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: undefined },
        { RUN_OPS_DATABASE_URL: undefined },
        { RUN_OPS_LEGACY_DATABASE_URL: undefined },
      ]) {
        overrides.env = { ...configured, ...missing };
        const without = actual.runsReplicationBootInputs();
        expect(without, JSON.stringify(missing)).toEqual({ hasMemoryDbRunStore: false });
        expect("memoryDbReader" in without, JSON.stringify(missing)).toBe(false);
        delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
      }
    } finally {
      overrides.env = {};
      delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
    }
  });
});

const LEADER_LOCK_PREFIX =
  "runs-replication:logical-replication-client:logical-replication-client:";

async function keyAbsentFor(probe: Redis, key: string, ms: number) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    expect(await probe.exists(key), `${key} exists`).toBe(0);
    await setTimeout(100);
  }
}

async function bootReplicationInstance() {
  delete (globalThis as any).__trigger_singletons?.runsReplicationInstance;
  vi.resetModules();
  return await import("~/services/runsReplicationInstance.server");
}

// Copied from runsReplicationService.part5.test.ts, where they are not exported.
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

/** The version a source with this origin generation writes for change sequence `n`. */
const V = (generation: number, n: bigint) => ((BigInt(generation) << 56n) | n).toString();

/** Waits until the run's visible row is `expected` (its tags too, when given). */
async function waitForRow(
  clickhouse: ClickHouse,
  runId: string,
  expected: { status: string; v: string; tags?: string[] }
) {
  const query = clickhouse.reader.query({
    name: "boot-memorydb-row",
    query:
      "SELECT status, toString(_version) AS v, tags FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.object({ status: z.string(), v: z.string(), tags: z.array(z.string()) }),
    params: z.object({ run_id: z.string() }),
  });
  await vi.waitFor(
    async () => {
      const [error, rows] = await query({ run_id: runId });
      expect(error).toBeNull();
      expect(rows).toHaveLength(1);
      const { tags, ...row } = rows![0]!;
      expect(expected.tags ? { ...row, tags } : row).toEqual(expected);
    },
    { timeout: 30_000, interval: 100 }
  );
}

async function payloadRowsOf(clickhouse: ClickHouse, runId: string) {
  const [error, rows] = await clickhouse.reader.query({
    name: "boot-memorydb-payload",
    query: "SELECT run_id FROM trigger_dev.raw_task_runs_payload_v1 WHERE run_id = {run_id:String}",
    schema: z.object({ run_id: z.string() }),
    params: z.object({ run_id: z.string() }),
  })({ run_id: runId });
  expect(error).toBeNull();
  return rows ?? [];
}

describe("runs replication boot", () => {
  const savedDatabaseUrl = process.env.DATABASE_URL;

  afterEach(() => {
    overrides.env = {};
    overrides.splitEnabled = undefined;
    overrides.clickhouseIsReady = undefined;
    overrides.bootInputs = undefined;
    overrides.memoryDbRunStore = undefined;
    overrides.clickhouseFor = undefined;
    process.env.DATABASE_URL = savedDatabaseUrl;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function bootSettings(
    postgresUri: string,
    redisOptions: { host?: string; port?: number; password?: string },
    slotName: string
  ) {
    process.env.DATABASE_URL = postgresUri;
    return {
      RUN_REPLICATION_ENABLED: "1",
      RUN_REPLICATION_CLICKHOUSE_URL: "http://127.0.0.1:1",
      RUN_REPLICATION_RUN_OPS_DATABASE_URL: undefined,
      RUN_REPLICATION_LEGACY_DATABASE_URL: postgresUri,
      RUN_REPLICATION_REDIS_HOST: redisOptions.host,
      RUN_REPLICATION_REDIS_PORT: redisOptions.port,
      RUN_REPLICATION_REDIS_PASSWORD: redisOptions.password,
      RUN_REPLICATION_REDIS_TLS_DISABLED: "true",
      RUN_REPLICATION_SLOT_NAME: slotName,
      RUN_REPLICATION_PUBLICATION_NAME: `${slotName}_publication`,
    } as Record<string, unknown>;
  }

  // Catches: a split-mode boot with no run-ops source that keeps running (under-counting every
  // run-ops run in ClickHouse), or one that takes the legacy leader lock before it exits.
  postgresAndRedisTest(
    "split mode on with no run-ops source: exits with 1 after a FATAL log and takes no leader lock",
    async ({ postgresContainer, redisOptions }) => {
      const slotName = "a1_boot_split_no_runops";
      overrides.env = bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName);
      overrides.splitEnabled = true;

      const exitCodes: unknown[] = [];
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        exitCodes.push(code);
      }) as never);
      const errorSpy = vi.spyOn(console, "error");
      const probe = new Redis(redisOptions);

      const mod = await bootReplicationInstance();
      try {
        await vi.waitFor(() => expect(exitCodes).toEqual([1]), { timeout: 15_000, interval: 50 });
        const fatal = errorSpy.mock.calls.findIndex((call) => String(call[0]).includes("FATAL"));
        expect(fatal).toBeGreaterThanOrEqual(0);
        expect(errorSpy.mock.invocationCallOrder[fatal]!).toBeLessThan(
          exitSpy.mock.invocationCallOrder[0]!
        );
        await keyAbsentFor(probe, `${LEADER_LOCK_PREFIX}${slotName}`, 2_000);
        expect(exitCodes).toEqual([1]);
      } finally {
        await mod.runsReplicationInstance?.shutdown();
        await probe.quit();
      }
    }
  );

  // Catches: a boot that starts before the ClickHouse registry is ready, or one that exits the
  // process when the legacy database cannot be reached instead of logging and staying up.
  postgresAndRedisTest(
    "split mode off and the legacy database unreachable: waits for the ClickHouse registry, logs the failed start, and does not exit",
    async ({ postgresContainer, redisOptions }) => {
      const slotName = "a1_boot_legacy_unreachable";
      const missing = new URL(postgresContainer.getConnectionUri());
      missing.pathname = "/a1_boot_database_that_does_not_exist";
      overrides.env = {
        ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
        RUN_REPLICATION_LEGACY_DATABASE_URL: missing.toString(),
      };
      overrides.splitEnabled = false;

      let resolveReady!: (ready: boolean) => void;
      const ready = new Promise<boolean>((resolve) => {
        resolveReady = resolve;
      });
      overrides.clickhouseIsReady = () => ready;

      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const errorSpy = vi.spyOn(console, "error");
      const probe = new Redis(redisOptions);
      const failedToStart = () =>
        errorSpy.mock.calls.filter((call) => String(call[0]).includes("failed to start"));

      const mod = await bootReplicationInstance();
      try {
        await keyAbsentFor(probe, `${LEADER_LOCK_PREFIX}${slotName}`, 2_000);
        expect(failedToStart()).toEqual([]);

        resolveReady(true);

        await vi.waitFor(() => expect(failedToStart()).toHaveLength(1), {
          timeout: 15_000,
          interval: 50,
        });
        const [, details] = failedToStart()[0]!;
        expect(String((details as { error: Error }).error.message)).toContain(
          "a1_boot_database_that_does_not_exist"
        );
        await setTimeout(1_000);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        await mod.runsReplicationInstance?.shutdown();
        await mod.runsReplicationInstance?.stop();
        await probe.quit();
      }
    }
  );

  /** A read that is never called: its client points nowhere and never connects. */
  function unusedReader() {
    return new StandInRunWriter({
      redis: createRedisClient({ host: "127.0.0.1", port: 1, lazyConnect: true }),
      overlapMs: 60_000,
    });
  }

  /** Stops the service the boot made live, and clears the registry, as the admin routes find it. */
  async function stopLiveService() {
    const live = await import("~/services/runsReplicationGlobal.server");
    const service = live.getRunsReplicationGlobal();
    await service?.stop();
    await service?.shutdown();
    live.unregisterRunsReplicationGlobal();
    live.setRunsReplicationConfiguredSources([]);
  }

  for (const splitEnabled of [false, true]) {
    // Catches: a MemoryDB misconfiguration that boots (with its source missing, without its read
    // or connection, or on unawaited async inserts, an out-of-range or a shared generation),
    // checked in one split mode only, or one that takes the legacy leader lock before it exits.
    postgresAndRedisTest(
      `refuses each MemoryDB misconfiguration and exits, with split mode ${splitEnabled ? "on" : "off"}`,
      async ({ postgresContainer, redisOptions }) => {
        const configured = {
          RUN_REPLICATION_MEMORYDB_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: "redis://127.0.0.1:1",
        };
        const cases = [
          {
            env: { RUN_REPLICATION_MEMORYDB_ENABLED: undefined },
            inputs: { hasMemoryDbRunStore: true },
            name: "MemoryDbSourceMissingError",
          },
          {
            env: configured,
            inputs: { hasMemoryDbRunStore: false },
            name: "MemoryDbReaderMissingError",
          },
          {
            env: { ...configured, RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: undefined },
            inputs: { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false },
            name: "MemoryDbConnectionMissingError",
          },
          {
            env: {
              ...configured,
              RUN_REPLICATION_INSERT_STRATEGY: "insert_async",
              RUN_REPLICATION_WAIT_FOR_ASYNC_INSERT: "0",
            },
            inputs: { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false },
            name: "MemoryDbAsyncInsertError",
          },
          {
            // Only "1" waits for async inserts, as the service reads it.
            env: {
              ...configured,
              RUN_REPLICATION_INSERT_STRATEGY: "insert_async",
              RUN_REPLICATION_WAIT_FOR_ASYNC_INSERT: "true",
            },
            inputs: { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false },
            name: "MemoryDbAsyncInsertError",
          },
          {
            env: { ...configured, RUN_REPLICATION_MEMORYDB_ORIGIN_GENERATION: 256 },
            inputs: { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false },
            name: "MemoryDbOriginGenerationOutOfRangeError",
          },
          {
            env: { ...configured, RUN_REPLICATION_MEMORYDB_ORIGIN_GENERATION: 0 },
            inputs: { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false },
            name: "DuplicateReplicationIdentityError",
          },
        ];
        // Split mode's check passes on this name; nothing connects to it before the exit.
        const runOps = new URL(postgresContainer.getConnectionUri());
        runOps.pathname = "/run_ops_database_that_does_not_exist";

        const exitCodes: unknown[] = [];
        const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          exitCodes.push(code);
        }) as never);
        const errorSpy = vi.spyOn(console, "error");
        const probe = new Redis(redisOptions);

        try {
          for (const [i, c] of cases.entries()) {
            const slotName = `memorydb_refusal_${splitEnabled ? "on" : "off"}_${i}`;
            overrides.env = {
              ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
              ...(splitEnabled && { RUN_REPLICATION_RUN_OPS_DATABASE_URL: runOps.toString() }),
              ...c.env,
            };
            overrides.splitEnabled = splitEnabled;
            overrides.bootInputs = c.inputs;
            overrides.clickhouseIsReady = async () => true;
            exitCodes.length = 0;
            exitSpy.mockClear();
            errorSpy.mockClear();

            const mod = await bootReplicationInstance();
            try {
              await vi.waitFor(() => expect(exitCodes).toEqual([1]), {
                timeout: 15_000,
                interval: 50,
              });
              const fatal = errorSpy.mock.calls.findIndex((call) =>
                String(call[0]).includes("FATAL")
              );
              expect(fatal, c.name).toBeGreaterThanOrEqual(0);
              expect(errorSpy.mock.invocationCallOrder[fatal]!).toBeLessThan(
                exitSpy.mock.invocationCallOrder[0]!
              );
              const [, details] = errorSpy.mock.calls[fatal]!;
              expect((details as { error: Error }).error.name).toBe(c.name);
              await keyAbsentFor(probe, `${LEADER_LOCK_PREFIX}${slotName}`, 2_000);
              expect(exitCodes).toEqual([1]);
            } finally {
              await mod.runsReplicationInstance?.shutdown();
            }
          }
        } finally {
          await probe.quit();
        }
      }
    );
  }

  for (const [splitEnabled, routing] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]) {
    // Catches: a boot that does not read the registered MemoryDB run store, so a process that can
    // store runs in MemoryDB starts without its MemoryDB source, in either split mode or with the
    // run store singleton on either arm.
    postgresAndRedisTest(
      `a process whose MemoryDB run store is registered and whose MemoryDB source is off exits, with split mode ${splitEnabled ? "on" : "off"}, run store routing ${routing ? "on" : "off"}`,
      async ({ postgresContainer, redisOptions }) => {
        const slotName = `memorydb_registered_${splitEnabled ? "on" : "off"}_${routing ? "routed" : "single"}`;
        // Split mode's check passes on this name; nothing connects to it before the exit.
        const runOps = new URL(postgresContainer.getConnectionUri());
        runOps.pathname = "/run_ops_database_that_does_not_exist";
        // The run store singleton routes only with both run-ops URLs set: set them, or clear them,
        // in the settings and in the process environment.
        const runOpsUrl = routing ? runOps.toString() : undefined;
        vi.stubEnv("RUN_OPS_DATABASE_URL", runOpsUrl);
        vi.stubEnv("RUN_OPS_LEGACY_DATABASE_URL", runOpsUrl);
        overrides.env = {
          ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
          ...(splitEnabled && { RUN_REPLICATION_RUN_OPS_DATABASE_URL: runOps.toString() }),
          RUN_OPS_DATABASE_URL: runOpsUrl,
          RUN_OPS_LEGACY_DATABASE_URL: runOpsUrl,
          RUN_REPLICATION_MEMORYDB_ENABLED: undefined,
        };
        overrides.splitEnabled = splitEnabled;
        overrides.memoryDbRunStore = {} as unknown as RunStore;
        overrides.clickhouseIsReady = async () => true;

        const exitCodes: unknown[] = [];
        const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
          exitCodes.push(code);
        }) as never);
        const errorSpy = vi.spyOn(console, "error");
        const probe = new Redis(redisOptions);

        const mod = await bootReplicationInstance();
        try {
          await vi.waitFor(() => expect(exitCodes).toEqual([1]), { timeout: 15_000, interval: 50 });
          const fatal = errorSpy.mock.calls.findIndex((call) => String(call[0]).includes("FATAL"));
          expect(fatal).toBeGreaterThanOrEqual(0);
          expect(errorSpy.mock.invocationCallOrder[fatal]!).toBeLessThan(
            exitSpy.mock.invocationCallOrder[0]!
          );
          const [, details] = errorSpy.mock.calls[fatal]!;
          expect((details as { error: Error }).error.name).toBe("MemoryDbSourceMissingError");
          await keyAbsentFor(probe, `${LEADER_LOCK_PREFIX}${slotName}`, 2_000);
          expect(exitCodes).toEqual([1]);
        } finally {
          await mod.runsReplicationInstance?.shutdown();
          await probe.quit();
        }
      }
    );
  }

  // Catches: a MemoryDB source that ticks, takes its lease or writes to ClickHouse before the
  // registry's first load, or that does not carry a run's create, completion and later change.
  replicationContainerTest.skipIf(!hasLocalRedisServer())(
    "with the MemoryDB source configured: waits for the ClickHouse registry, then carries a run's create, completion and a change after completion",
    async ({ postgresContainer, prisma, redisOptions, clickhouseContainer }) => {
      const slotName = "boot_memorydb_configured";
      // Not the default 254, so the versions and the registry show the setting is used.
      const generation = 253;
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const cluster = await startLocalRedisCluster();
      const client = createRedisClusterClient({ nodes: cluster.nodes });
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "boot-memorydb",
        logLevel: "warn",
      });
      const factoryCalls: number[] = [];
      let releasedAt = Number.POSITIVE_INFINITY;
      let resolveReady!: (ready: boolean) => void;
      const ready = new Promise<boolean>((resolve) => {
        resolveReady = resolve;
      });
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);

      try {
        await client.connect();
        const writer = new StandInRunWriter({ redis: client, overlapMs: 60_000 });
        overrides.bootInputs = { memoryDbReader: writer, hasMemoryDbRunStore: false };
        overrides.clickhouseFor = () => {
          factoryCalls.push(Date.now());
          return clickhouse;
        };
        overrides.clickhouseIsReady = () => ready;
        overrides.splitEnabled = false;
        overrides.env = {
          ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
          RUN_REPLICATION_FLUSH_INTERVAL_MS: 100,
          RUN_REPLICATION_MEMORYDB_ENABLED: "1",
          RUN_REPLICATION_MEMORYDB_ORIGIN_GENERATION: generation,
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: `redis://127.0.0.1:${cluster.nodes[0]!.port}`,
        };
        const env = await seedOrgEnvironment(prisma, "memorydb-boot");
        const row = await prisma.taskRun.create({ data: runData(env, "boot") });
        const created: TaskRun = { ...row, id: `${row.id}m`, friendlyId: `${row.friendlyId}_m` };
        const next = (state: TaskRun, patch: Partial<TaskRun>): TaskRun => ({
          ...state,
          ...patch,
          updatedAt: new Date(state.updatedAt.getTime() + 1_000),
        });

        await bootReplicationInstance();
        expect(await writer.create(created)).toBe(1n);
        const executing = next(created, { status: "EXECUTING" });
        expect(await writer.write(executing)).toBe(2n);

        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          expect(await client.exists(feedLeaseKey())).toBe(0);
          expect(factoryCalls).toEqual([]);
          await setTimeout(100);
        }

        releasedAt = Date.now();
        resolveReady(true);
        await waitForRow(clickhouse, created.id, { status: "EXECUTING", v: V(generation, 2n) });

        const completed = next(executing, {
          status: "COMPLETED_SUCCESSFULLY",
          completedAt: new Date(),
        });
        expect(await writer.write(completed)).toBe(3n);
        await waitForRow(clickhouse, created.id, {
          status: "COMPLETED_SUCCESSFULLY",
          v: V(generation, 3n),
        });

        const tagged = next(completed, { runTags: ["tag-after-completion"] });
        expect(await writer.write(tagged)).toBe(4n);
        await waitForRow(clickhouse, created.id, {
          status: "COMPLETED_SUCCESSFULLY",
          v: V(generation, 4n),
          tags: ["tag-after-completion"],
        });

        const payloads = await vi.waitFor(
          async () => {
            const rows = await payloadRowsOf(clickhouse, created.id);
            expect(rows.length).toBeGreaterThan(0);
            return rows;
          },
          { timeout: 10_000, interval: 100 }
        );
        expect(payloads).toHaveLength(1);
        expect(factoryCalls.length).toBeGreaterThan(0);
        expect(factoryCalls.filter((at) => at < releasedAt)).toEqual([]);
        const { getRunsReplicationConfiguredSources } =
          await import("~/services/runsReplicationGlobal.server");
        expect(getRunsReplicationConfiguredSources()).toEqual([
          { id: "legacy", slotName, originGeneration: 0 },
          {
            kind: "memorydb",
            id: "memorydb",
            originGeneration: generation,
            isLeader: expect.any(Function),
          },
        ]);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        resolveReady(true);
        await stopLiveService();
        await cluster.stop();
        await client.quit().catch(() => {});
      }
    }
  );

  // Catches: a boot that reads the setting as on for anything but "1", or that opens a MemoryDB
  // connection, changes the registry or exits while the source is not configured.
  postgresAndRedisTest(
    "with the MemoryDB source not configured: starts as on base and opens no MemoryDB connection",
    async ({ postgresContainer, redisOptions }) => {
      const slotName = "boot_memorydb_not_configured";
      let accepted = 0;
      const sockets = new Set<net.Socket>();
      const listener = net.createServer((socket) => {
        accepted++;
        sockets.add(socket);
        socket.on("error", () => {});
      });
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const port = (listener.address() as net.AddressInfo).port;

      overrides.env = {
        ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
        RUN_REPLICATION_MEMORYDB_ENABLED: "true",
        RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: `redis://127.0.0.1:${port}`,
      };
      overrides.splitEnabled = false;
      overrides.clickhouseIsReady = async () => true;
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const probe = new Redis(redisOptions);

      const mod = await bootReplicationInstance();
      try {
        await vi.waitFor(
          async () => expect(await probe.exists(`${LEADER_LOCK_PREFIX}${slotName}`)).toBe(1),
          { timeout: 15_000, interval: 100 }
        );
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          expect(accepted).toBe(0);
          await setTimeout(100);
        }
        const { getRunsReplicationConfiguredSources } =
          await import("~/services/runsReplicationGlobal.server");
        expect(getRunsReplicationConfiguredSources()).toEqual([
          { id: "legacy", slotName, originGeneration: 0 },
        ]);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        await mod.runsReplicationInstance?.shutdown();
        await mod.runsReplicationInstance?.stop();
        await probe.quit();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
      }
    }
  );

  // Catches: a boot that stops, exits or never starts today's sources when MemoryDB cannot be
  // reached, or that does not say so.
  postgresAndRedisTest(
    "with MemoryDB unreachable at boot: logs it and starts today's sources",
    async ({ postgresContainer, redisOptions }) => {
      const slotName = "boot_memorydb_unreachable";
      overrides.env = {
        ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
        RUN_REPLICATION_MEMORYDB_ENABLED: "1",
        RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: "redis://127.0.0.1:1",
      };
      overrides.bootInputs = { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false };
      overrides.splitEnabled = false;
      overrides.clickhouseIsReady = async () => true;
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const errorSpy = vi.spyOn(console, "error");
      const probe = new Redis(redisOptions);

      await bootReplicationInstance();
      try {
        await vi.waitFor(
          async () => expect(await probe.exists(`${LEADER_LOCK_PREFIX}${slotName}`)).toBe(1),
          { timeout: 15_000, interval: 100 }
        );
        // The connect is not awaited, so its failure can be logged after the start.
        await vi.waitFor(
          () =>
            expect(
              errorSpy.mock.calls.filter((call) =>
                String(call[0]).includes("MemoryDB connection failed")
              )
            ).toHaveLength(1),
          { timeout: 5_000, interval: 50 }
        );
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        await stopLiveService();
        await probe.quit();
      }
    }
  );

  // Catches: a boot that waits for the MemoryDB connection before starting today's sources. On a
  // cluster that knows its slots but reports cluster_state:fail, ioredis never settles connect().
  postgresAndRedisTest.skipIf(!hasLocalRedisServer())(
    "with MemoryDB partly available at boot (slots unassigned): starts today's sources",
    async ({ postgresContainer, redisOptions }) => {
      const slotName = "boot_memorydb_partial";
      overrides.bootInputs = { memoryDbReader: unusedReader(), hasMemoryDbRunStore: false };
      overrides.splitEnabled = false;
      overrides.clickhouseIsReady = async () => true;
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
      const probe = new Redis(redisOptions);
      let cluster: Awaited<ReturnType<typeof startLocalRedisCluster>> | undefined;

      try {
        // Set up inside the try, so a failed setup still stops the cluster's redis-server processes.
        cluster = await startLocalRedisCluster();
        for (const { port } of cluster.nodes)
          cluster.cli(port, "cluster", "delslotsrange", "0", "99");
        await vi.waitFor(
          () => {
            for (const { port } of cluster!.nodes) {
              expect(cluster!.cli(port, "cluster", "info")).toContain("cluster_state:fail");
            }
          },
          { timeout: 15_000, interval: 100 }
        );
        overrides.env = {
          ...bootSettings(postgresContainer.getConnectionUri(), redisOptions, slotName),
          RUN_REPLICATION_MEMORYDB_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: `redis://127.0.0.1:${cluster.nodes[0]!.port}`,
        };

        await bootReplicationInstance();
        await vi.waitFor(
          async () => expect(await probe.exists(`${LEADER_LOCK_PREFIX}${slotName}`)).toBe(1),
          { timeout: 15_000, interval: 100 }
        );
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        await stopLiveService();
        await probe.quit();
        await cluster?.stop();
      }
    }
  );
});

describe("runs replication admin routes", () => {
  afterEach(() => {
    overrides.env = {};
    overrides.db = undefined;
  });

  // Catches: the status route misreporting a source's leadership, or stop and start not
  // releasing and retaking each source's leader lock.
  postgresAndRedisTest(
    "status, stop and start report and move each source's leadership",
    async ({ postgresContainer, prisma, redisOptions, network }) => {
      overrides.db = prisma;
      overrides.env = {
        RUN_REPLICATION_ENABLED: "1",
        RUN_REPLICATION_REDIS_HOST: redisOptions.host,
        RUN_REPLICATION_REDIS_PORT: redisOptions.port,
        RUN_REPLICATION_REDIS_PASSWORD: redisOptions.password,
        RUN_REPLICATION_REDIS_TLS_DISABLED: "true",
      };

      const { url: newUrl, container: pg17 } = await createPostgresContainer(network, {
        imageTag: "docker.io/postgres:17",
      });

      vi.resetModules();
      const { loader: statusLoader } =
        await import("~/routes/admin.api.v1.runs-replication.status");
      const { action: stopAction } = await import("~/routes/admin.api.v1.runs-replication.stop");
      const { action: startAction } = await import("~/routes/admin.api.v1.runs-replication.start");
      const {
        setRunsReplicationConfiguredSources,
        setRunsReplicationGlobal,
        unregisterRunsReplicationGlobal,
      } = await import("~/services/runsReplicationGlobal.server");
      const { RunsReplicationService: Service } =
        await import("~/services/runsReplicationService.server");

      const sources = buildReplicationSources({
        splitEnabled: true,
        legacyUrl: postgresContainer.getConnectionUri(),
        newUrl,
        legacySlotName: "a1_routes_legacy",
        legacyPublicationName: "a1_routes_legacy_pub",
        legacyOriginGeneration: 0,
        newSlotName: "a1_routes_new",
        newPublicationName: "a1_routes_new_pub",
        newOriginGeneration: 1,
      });
      const configured = sources.map((s) => ({
        id: s.id,
        slotName: s.slotName,
        originGeneration: s.originGeneration,
      }));

      const call = async (handler: unknown, path: string, method: "GET" | "POST") => {
        const response = (await (handler as any)({
          request: new Request(`https://test.trigger.dev/admin/api/v1/runs-replication/${path}`, {
            method,
          }),
          params: {},
          context: {},
        })) as Response;
        return { status: response.status, body: await response.json() };
      };
      const status = () => call(statusLoader, "status", "GET");
      const withLeaders = (leader: boolean) => ({
        status: 200,
        body: { enabled: true, sources: configured.map((s) => ({ ...s, leader })) },
      });

      let service: RunsReplicationService | undefined;
      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
        const newPrisma = new PrismaClient({ datasources: { db: { url: newUrl } } });
        try {
          await newPrisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
        } finally {
          await newPrisma.$disconnect();
        }

        service = new Service({
          clickhouseFactory: new TestReplicationClickhouseFactory(
            new ClickHouse({ url: "http://127.0.0.1:1", name: "unused", logLevel: "warn" })
          ),
          serviceName: "runs-replication",
          pgConnectionUrl: postgresContainer.getConnectionUri(),
          slotName: "a1_routes_legacy",
          publicationName: "a1_routes_legacy_pub",
          redisOptions: { ...redisOptions, keyPrefix: "runs-replication:" },
          sources,
          maxFlushConcurrency: 1,
          flushIntervalMs: 100,
          flushBatchSize: 1,
          leaderLockTimeoutMs: 5000,
          leaderLockExtendIntervalMs: 1000,
          ackIntervalSeconds: 5,
          logLevel: "warn",
        });
        setRunsReplicationGlobal(service);
        setRunsReplicationConfiguredSources(configured);
        await service.start();

        await vi.waitFor(async () => expect(await status()).toEqual(withLeaders(true)), {
          timeout: 15_000,
          interval: 100,
        });

        // Leadership is read per source: point the second source at a slot no service holds.
        const mixed = [configured[0]!, { ...configured[1]!, slotName: "routes_unheld_slot" }];
        setRunsReplicationConfiguredSources(mixed);
        expect(await status()).toEqual({
          status: 200,
          body: {
            enabled: true,
            sources: [
              { ...mixed[0], leader: true },
              { ...mixed[1], leader: false },
            ],
          },
        });
        setRunsReplicationConfiguredSources(configured);

        expect(await call(stopAction, "stop", "POST")).toEqual({
          status: 200,
          body: { success: true },
        });
        expect(await status()).toEqual(withLeaders(false));

        expect(await call(startAction, "start", "POST")).toEqual({
          status: 200,
          body: { success: true },
        });
        await vi.waitFor(async () => expect(await status()).toEqual(withLeaders(true)), {
          timeout: 15_000,
          interval: 100,
        });

        // Recorded on base: with replication switched off the route reports it off, with the
        // sources' live leadership.
        overrides.env = { ...overrides.env, RUN_REPLICATION_ENABLED: "0" };
        expect(await status()).toEqual({
          status: 200,
          body: { enabled: false, sources: configured.map((s) => ({ ...s, leader: true })) },
        });

        setRunsReplicationConfiguredSources([]);
        overrides.env = { ...overrides.env, RUN_REPLICATION_ENABLED: "1" };
        expect(await status()).toEqual({ status: 200, body: { enabled: false, sources: [] } });
      } finally {
        unregisterRunsReplicationGlobal();
        setRunsReplicationConfiguredSources([]);
        await service?.stop();
        await pg17.stop({ timeout: 0 });
      }
    }
  );

  // Catches: the status route leaving out the MemoryDB source, misreading its lease, probing it
  // by slot, failing while MemoryDB is unreachable, or stop and start not reaching its reader.
  postgresAndRedisTest(
    "status, stop and start report and move the MemoryDB source's leadership, and the route answers while MemoryDB is unreachable",
    async ({ postgresContainer, prisma, redisOptions }) => {
      overrides.db = prisma;
      overrides.env = {
        RUN_REPLICATION_ENABLED: "1",
        RUN_REPLICATION_REDIS_HOST: redisOptions.host,
        RUN_REPLICATION_REDIS_PORT: redisOptions.port,
        RUN_REPLICATION_REDIS_PASSWORD: redisOptions.password,
        RUN_REPLICATION_REDIS_TLS_DISABLED: "true",
      };

      vi.resetModules();
      const { loader: statusLoader } =
        await import("~/routes/admin.api.v1.runs-replication.status");
      const { action: stopAction } = await import("~/routes/admin.api.v1.runs-replication.stop");
      const { action: startAction } = await import("~/routes/admin.api.v1.runs-replication.start");
      const {
        setRunsReplicationConfiguredSources,
        setRunsReplicationGlobal,
        unregisterRunsReplicationGlobal,
      } = await import("~/services/runsReplicationGlobal.server");
      const { RunsReplicationService: Service } =
        await import("~/services/runsReplicationService.server");
      const { logger } = await import("~/services/logger.server");

      const [legacy] = buildReplicationSources({
        splitEnabled: false,
        legacyUrl: postgresContainer.getConnectionUri(),
        legacySlotName: "memorydb_routes_legacy",
        legacyPublicationName: "memorydb_routes_legacy_pub",
        legacyOriginGeneration: 0,
        newSlotName: "memorydb_routes_new",
        newPublicationName: "memorydb_routes_new_pub",
        newOriginGeneration: 1,
      });
      const redis = createRedisClient(redisOptions);
      const unreachable = createRedisClient({
        host: "127.0.0.1",
        port: 1,
        enableOfflineQueue: false,
      });
      const memorydb: RunsReplicationServiceSource = {
        kind: "memorydb",
        id: "memorydb",
        originGeneration: 254,
        reader: new StandInRunWriter({ redis, overlapMs: 60_000 }),
        feedStore: new ClickhouseFeedStore(redis),
      };
      const sources = [legacy!, memorydb];

      const call = async (handler: unknown, path: string, method: "GET" | "POST") => {
        const response = (await (handler as any)({
          request: new Request(`https://test.trigger.dev/admin/api/v1/runs-replication/${path}`, {
            method,
          }),
          params: {},
          context: {},
        })) as Response;
        return { status: response.status, body: await response.json() };
      };
      const status = () => call(statusLoader, "status", "GET");
      const withLeaders = (legacyLeader: boolean, memoryDbLeader: boolean) => ({
        status: 200,
        body: {
          enabled: true,
          sources: [
            {
              id: "legacy",
              slotName: "memorydb_routes_legacy",
              originGeneration: 0,
              leader: legacyLeader,
            },
            { id: "memorydb", slotName: null, originGeneration: 254, leader: memoryDbLeader },
          ],
        },
      });

      let service: RunsReplicationService | undefined;
      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
        service = new Service({
          clickhouseFactory: new TestReplicationClickhouseFactory(
            new ClickHouse({ url: "http://127.0.0.1:1", name: "unused", logLevel: "warn" })
          ),
          serviceName: "runs-replication",
          pgConnectionUrl: postgresContainer.getConnectionUri(),
          slotName: "memorydb_routes_legacy",
          publicationName: "memorydb_routes_legacy_pub",
          redisOptions: { ...redisOptions, keyPrefix: "runs-replication:" },
          sources,
          maxFlushConcurrency: 1,
          flushIntervalMs: 100,
          flushBatchSize: 1,
          leaderLockTimeoutMs: 5000,
          leaderLockExtendIntervalMs: 1000,
          ackIntervalSeconds: 5,
          logLevel: "warn",
        });
        setRunsReplicationGlobal(service);
        setRunsReplicationConfiguredSources(configuredReplicationSources(sources));
        await service.start();

        await vi.waitFor(async () => expect(await status()).toEqual(withLeaders(true, true)), {
          timeout: 15_000,
          interval: 100,
        });

        expect(await call(stopAction, "stop", "POST")).toEqual({
          status: 200,
          body: { success: true },
        });
        expect(await status()).toEqual(withLeaders(false, false));

        expect(await call(startAction, "start", "POST")).toEqual({
          status: 200,
          body: { success: true },
        });
        await vi.waitFor(async () => expect(await status()).toEqual(withLeaders(true, true)), {
          timeout: 15_000,
          interval: 100,
        });

        setRunsReplicationConfiguredSources(
          configuredReplicationSources([
            legacy!,
            { ...memorydb, feedStore: new ClickhouseFeedStore(unreachable) },
          ])
        );
        const warnSpy = vi.spyOn(logger, "warn");
        expect(await status()).toEqual(withLeaders(true, false));
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]![1]).toMatchObject({ sourceId: "memorydb" });
      } finally {
        vi.restoreAllMocks();
        unregisterRunsReplicationGlobal();
        setRunsReplicationConfiguredSources([]);
        await service?.stop();
        await redis.quit();
        unreachable.disconnect();
      }
    }
  );
});
