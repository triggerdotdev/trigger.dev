import { ClickHouse } from "@internal/clickhouse";
import {
  createPostgresContainer,
  postgresAndRedisTest,
  replicationContainerTest,
} from "@internal/testcontainers";
import { PrismaClient } from "@trigger.dev/database";
import Redis from "ioredis";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

// Settings, split mode, the ClickHouse registry's readiness, the database client and the admin
// check, set per test. Each mock forwards to the real module unless a test has set a value, so
// the file's other tests run against the real modules.
const overrides = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  splitEnabled: undefined as boolean | undefined,
  clickhouseIsReady: undefined as (() => Promise<boolean>) | undefined,
  db: undefined as unknown,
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

vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", async (importOriginal) => {
  const actual = (await importOriginal()) as { clickhouseFactory: object };
  return {
    ...actual,
    clickhouseFactory: new Proxy(actual.clickhouseFactory, {
      get(target, prop) {
        if (prop === "isReady" && overrides.clickhouseIsReady) return overrides.clickhouseIsReady;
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
import {
  assertReplicationCoversSplit,
  buildReplicationSources,
  SplitReplicationMisconfiguredError,
} from "~/services/runsReplicationInstance.server";
import { RunsReplicationService } from "~/services/runsReplicationService.server";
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

describe("runs replication boot", () => {
  const savedDatabaseUrl = process.env.DATABASE_URL;

  afterEach(() => {
    overrides.env = {};
    overrides.splitEnabled = undefined;
    overrides.clickhouseIsReady = undefined;
    process.env.DATABASE_URL = savedDatabaseUrl;
    vi.restoreAllMocks();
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
});
