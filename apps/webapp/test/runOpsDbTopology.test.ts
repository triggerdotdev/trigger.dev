import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { context, propagation, trace } from "@opentelemetry/api";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { PrismaInstrumentation } from "@prisma/instrumentation";
import { postgresTest } from "@internal/testcontainers";
import { isReadReplicaClient } from "@internal/run-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildReplicaClient,
  buildWriterClient,
  sameDatabaseTarget,
  selectRunOpsTopology,
} from "~/db.server";
import { collectDatabaseClientMetrics } from "~/utils/databaseMetrics.server";

const cp = { writer: {} as any, replica: {} as any };

describe("selectRunOpsTopology (pure)", () => {
  it("split OFF: all run-ops handles collapse to control-plane and NO client is built", () => {
    const buildNewWriter = vi.fn();
    const buildNewReplica = vi.fn();
    const buildLegacyWriter = vi.fn();
    const buildLegacyReplica = vi.fn();
    const topo = selectRunOpsTopology(
      { splitEnabled: false, legacyUrl: "postgres://a", newUrl: "postgres://b" },
      { controlPlane: cp, buildNewWriter, buildNewReplica, buildLegacyWriter, buildLegacyReplica }
    );
    // new + legacy run-ops collapse to the control-plane client refs (no second connection).
    expect(topo.newRunOps.writer).toBe(cp.writer);
    expect(topo.newRunOps.replica).toBe(cp.replica);
    expect(topo.legacyRunOps).toBe(cp);
    expect(topo.controlPlane).toBe(cp);
    expect(buildNewWriter).not.toHaveBeenCalled(); // no second connection opened
    expect(buildNewReplica).not.toHaveBeenCalled();
    expect(buildLegacyWriter).not.toHaveBeenCalled();
    expect(buildLegacyReplica).not.toHaveBeenCalled();
  });

  it("split ON but a URL missing: still aliases legacy to control-plane and builds nothing", () => {
    const buildNewWriter = vi.fn();
    const buildLegacyWriter = vi.fn();
    const topo = selectRunOpsTopology(
      { splitEnabled: true, newUrl: "postgres://b" }, // no legacyUrl
      {
        controlPlane: cp,
        buildNewWriter,
        buildNewReplica: vi.fn(),
        buildLegacyWriter,
        buildLegacyReplica: vi.fn(),
      }
    );
    expect(topo.legacyRunOps).toBe(cp);
    expect(topo.newRunOps.writer).toBe(cp.writer);
    expect(buildNewWriter).not.toHaveBeenCalled();
    expect(buildLegacyWriter).not.toHaveBeenCalled();
  });

  it("split ON + legacySharesControlPlane: aliases legacy to control-plane and builds NO legacy client", () => {
    const newWriter = { tag: "nw" } as any;
    const newReplica = { tag: "nr" } as any;
    const buildNewWriter = vi.fn().mockReturnValue(newWriter);
    const buildNewReplica = vi.fn().mockReturnValue(newReplica);
    const buildLegacyWriter = vi.fn();
    const buildLegacyReplica = vi.fn();
    const topo = selectRunOpsTopology(
      {
        splitEnabled: true,
        legacyUrl: "postgres://same",
        legacyReplicaUrl: "postgres://same-r",
        newUrl: "postgres://new",
        newReplicaUrl: "postgres://new-r",
        legacySharesControlPlane: true,
      },
      { controlPlane: cp, buildNewWriter, buildNewReplica, buildLegacyWriter, buildLegacyReplica }
    );
    // Legacy reuses the control-plane pair by reference — no second pool against the same server.
    expect(topo.legacyRunOps).toBe(cp);
    expect(buildLegacyWriter).not.toHaveBeenCalled();
    expect(buildLegacyReplica).not.toHaveBeenCalled();
    // New run-ops still builds its own (independent) client.
    expect(topo.newRunOps.writer).toBe(newWriter);
    expect(topo.newRunOps.replica).toBe(newReplica);
  });

  it("split ON (flag off): legacy builds its OWN writer + replica (independent, not aliased)", () => {
    const newWriter = { tag: "nw" } as any;
    const newReplica = { tag: "nr" } as any;
    const legacyWriter = { tag: "lw" } as any;
    const legacyReplica = { tag: "lr" } as any;
    const buildNewWriter = vi.fn().mockReturnValue(newWriter);
    const buildNewReplica = vi.fn().mockReturnValue(newReplica);
    const buildLegacyWriter = vi.fn().mockReturnValue(legacyWriter);
    const buildLegacyReplica = vi.fn().mockReturnValue(legacyReplica);
    const topo = selectRunOpsTopology(
      {
        splitEnabled: true,
        legacyUrl: "postgres://legacy",
        legacyReplicaUrl: "postgres://legacy-r",
        newUrl: "postgres://new",
        newReplicaUrl: "postgres://new-r",
      },
      { controlPlane: cp, buildNewWriter, buildNewReplica, buildLegacyWriter, buildLegacyReplica }
    );
    expect(topo.newRunOps.writer).toBe(newWriter);
    expect(topo.newRunOps.replica).toBe(newReplica);
    expect(topo.controlPlane).toBe(cp);
    // Track 2: legacy is its own independent client now, NOT the control-plane pair.
    expect(topo.legacyRunOps).not.toBe(cp);
    expect(topo.legacyRunOps.writer).toBe(legacyWriter);
    expect(topo.legacyRunOps.replica).toBe(legacyReplica);
    expect(buildLegacyWriter).toHaveBeenCalledTimes(1);
    expect(buildLegacyReplica).toHaveBeenCalledTimes(1);
  });

  it("split ON without a new replica URL: new replica falls back to the new writer", () => {
    const newWriter = { tag: "nw" } as any;
    const buildNewWriter = vi.fn().mockReturnValue(newWriter);
    const buildNewReplica = vi.fn();
    const topo = selectRunOpsTopology(
      { splitEnabled: true, legacyUrl: "postgres://legacy", newUrl: "postgres://new" },
      {
        controlPlane: cp,
        buildNewWriter,
        buildNewReplica,
        buildLegacyWriter: vi.fn().mockReturnValue({ tag: "lw" } as any),
        buildLegacyReplica: vi.fn(),
      }
    );
    expect(topo.newRunOps.replica).toBe(newWriter);
    expect(buildNewReplica).not.toHaveBeenCalled();
  });

  it("split ON without a legacy replica URL: legacy replica falls back to the legacy writer", () => {
    const legacyWriter = { tag: "lw" } as any;
    const buildLegacyWriter = vi.fn().mockReturnValue(legacyWriter);
    const buildLegacyReplica = vi.fn();
    const topo = selectRunOpsTopology(
      { splitEnabled: true, legacyUrl: "postgres://legacy", newUrl: "postgres://new" },
      {
        controlPlane: cp,
        buildNewWriter: vi.fn().mockReturnValue({ tag: "nw" } as any),
        buildNewReplica: vi.fn(),
        buildLegacyWriter,
        buildLegacyReplica,
      }
    );
    expect(topo.legacyRunOps.writer).toBe(legacyWriter);
    expect(topo.legacyRunOps.replica).toBe(legacyWriter);
    expect(buildLegacyReplica).not.toHaveBeenCalled();
  });

  const baseSplit = {
    splitEnabled: true,
    legacyUrl: "postgres://legacy",
    newUrl: "postgres://new",
  };
  const baseBuilders = () => ({
    controlPlane: cp,
    buildNewWriter: vi.fn().mockReturnValue({ tag: "nw" } as any),
    buildNewReplica: vi.fn().mockReturnValue({ tag: "nr" } as any),
    buildLegacyWriter: vi.fn().mockReturnValue({ tag: "lw" } as any),
    buildLegacyReplica: vi.fn().mockReturnValue({ tag: "lr" } as any),
  });

  it("no descriptors: the shards map is empty", () => {
    const topo = selectRunOpsTopology(baseSplit, baseBuilders());
    expect(topo.shards.size).toBe(0);
  });

  it("two descriptors: two shard client pairs, each built once", () => {
    const buildShardWriter = vi.fn((s: any) => ({ tag: `w:${s.key}` }) as any);
    const buildShardReplica = vi.fn((s: any) => ({ tag: `r:${s.key}` }) as any);
    const topo = selectRunOpsTopology(
      {
        ...baseSplit,
        shards: [
          { key: "a", url: "postgres://a", replicaUrl: "postgres://a-r" },
          { key: "b", url: "postgres://b" },
        ],
      },
      { ...baseBuilders(), buildShardWriter, buildShardReplica }
    );
    expect(topo.shards.size).toBe(2);
    expect(topo.shards.get("a")!.writer).toEqual({ tag: "w:a" });
    // b has no replicaUrl, so its replica falls back to its writer (buildShardReplica not called for b).
    expect(topo.shards.get("b")!.replica).toEqual({ tag: "w:b" });
    expect(buildShardWriter).toHaveBeenCalledTimes(2);
    expect(buildShardReplica).toHaveBeenCalledTimes(1);
  });

  it("an alias descriptor reuses newRunOps by reference and calls no shard builder", () => {
    const buildShardWriter = vi.fn();
    const buildShardReplica = vi.fn();
    const topo = selectRunOpsTopology(
      { ...baseSplit, shards: [{ key: "a", aliasOf: "new" }] },
      { ...baseBuilders(), buildShardWriter, buildShardReplica }
    );
    expect(topo.shards.get("a")).toBe(topo.newRunOps);
    expect(buildShardWriter).not.toHaveBeenCalled();
    expect(buildShardReplica).not.toHaveBeenCalled();
  });

  it("throws when a non-aliased shard has no url (guards the shard.url non-null assertion)", () => {
    expect(() =>
      selectRunOpsTopology(
        { ...baseSplit, shards: [{ key: "a" }] },
        { ...baseBuilders(), buildShardWriter: vi.fn(), buildShardReplica: vi.fn() }
      )
    ).toThrow(/shard "a" needs a url/);
  });

  it("throws when a non-aliased shard is configured but the shard builders are absent", () => {
    expect(() =>
      selectRunOpsTopology(
        { ...baseSplit, shards: [{ key: "a", url: "postgres://a" }] },
        baseBuilders()
      )
    ).toThrow(/shard "a" needs a url and shard builders/);
  });
});

describe("sameDatabaseTarget", () => {
  it("same host/port/db/user is a match despite differing query params and password", () => {
    expect(
      sameDatabaseTarget(
        "postgresql://user:secret1@db.internal:5432/trigger?connection_limit=10&application_name=api",
        "postgresql://user:secret2@db.internal:5432/trigger?connection_limit=55"
      )
    ).toBe(true);
  });

  it("treats a missing port as the default 5432", () => {
    expect(
      sameDatabaseTarget(
        "postgresql://user@db.internal/trigger",
        "postgresql://user@db.internal:5432/trigger"
      )
    ).toBe(true);
  });

  it("differs on host, port, dbname, or user", () => {
    const base = "postgresql://user@db.internal:5432/trigger";
    expect(sameDatabaseTarget(base, "postgresql://user@other.internal:5432/trigger")).toBe(false);
    expect(sameDatabaseTarget(base, "postgresql://user@db.internal:6432/trigger")).toBe(false);
    expect(sameDatabaseTarget(base, "postgresql://user@db.internal:5432/other")).toBe(false);
    expect(sameDatabaseTarget(base, "postgresql://other@db.internal:5432/trigger")).toBe(false);
  });

  it("returns false for undefined or unparseable input", () => {
    expect(sameDatabaseTarget(undefined, "postgresql://user@db/trigger")).toBe(false);
    expect(sameDatabaseTarget("postgresql://user@db/trigger", undefined)).toBe(false);
    expect(sameDatabaseTarget("not a url", "also not a url")).toBe(false);
  });

  it("matches the prod-shaped legacy-vs-cp writer pair, not the new replica", () => {
    const cpWriter = "postgresql://master:pw@rds-writer.internal:5432/pgtrigger";
    const legacyWriter =
      "postgresql://master:pw@rds-writer.internal:5432/pgtrigger?connection_limit=25";
    const newReplica = "postgresql://master%7Creplica:pw@ps-host.internal:5432/pgtrigger";
    expect(sameDatabaseTarget(cpWriter, legacyWriter)).toBe(true);
    expect(sameDatabaseTarget(cpWriter, newReplica)).toBe(false);
  });
});

describe("selectRunOpsTopology (integration, real containers)", () => {
  it("split OFF: opens exactly one DB; all run-ops handles share the control-plane client", async () => {
    const pg = await new PostgreSqlContainer("docker.io/postgres:14").start();
    try {
      const cpWriter = buildWriterClient({ url: pg.getConnectionUri(), clientType: "cp" });
      const cp = { writer: cpWriter, replica: cpWriter };
      const builtUrls: string[] = [];
      const topo = selectRunOpsTopology(
        { splitEnabled: false, legacyUrl: pg.getConnectionUri(), newUrl: pg.getConnectionUri() },
        {
          controlPlane: cp,
          buildNewWriter: (url) => {
            builtUrls.push(url);
            return buildWriterClient({ url, clientType: "x" }) as any;
          },
          buildNewReplica: (url) => {
            builtUrls.push(url);
            return buildReplicaClient({ url, clientType: "x" }) as any;
          },
          buildLegacyWriter: (url) => {
            builtUrls.push(url);
            return buildWriterClient({ url, clientType: "legacy" });
          },
          buildLegacyReplica: (url) => {
            builtUrls.push(url);
            return buildReplicaClient({ url, clientType: "legacy" });
          },
        }
      );
      expect(builtUrls).toHaveLength(0); // no second connection opened (legacy included)
      expect(topo.newRunOps.writer).toBe(cp.writer);
      expect(topo.newRunOps.replica).toBe(cp.replica);
      expect(topo.legacyRunOps).toBe(cp);
      await topo.newRunOps.writer.$queryRawUnsafe("SELECT 1");
      await cpWriter.$disconnect();
    } finally {
      await pg.stop();
    }
  }, 60_000);

  it("split ON (flag off): constructs CP + INDEPENDENT legacy-run-ops + new-run-ops + replicas", async () => {
    const rds = await new PostgreSqlContainer("docker.io/postgres:14").start();
    const ps = await new PostgreSqlContainer("docker.io/postgres:17").start();
    try {
      const cpWriter = buildWriterClient({ url: rds.getConnectionUri(), clientType: "cp" });
      const cp = { writer: cpWriter, replica: cpWriter };
      const topo = selectRunOpsTopology(
        {
          splitEnabled: true,
          // Divergent-DB stage (legacySharesControlPlane omitted): legacy builds an INDEPENDENT
          // client with its own pool — never the cp object.
          legacyUrl: rds.getConnectionUri(),
          legacyReplicaUrl: rds.getConnectionUri(),
          newUrl: ps.getConnectionUri(),
        },
        {
          controlPlane: cp,
          buildNewWriter: (url, ct) => buildWriterClient({ url, clientType: ct }) as any,
          buildNewReplica: (url, ct) => buildReplicaClient({ url, clientType: ct }) as any,
          buildLegacyWriter: (url, ct) => buildWriterClient({ url, clientType: ct }),
          buildLegacyReplica: (url, ct) => buildReplicaClient({ url, clientType: ct }),
        }
      );
      expect(topo.controlPlane).toBe(cp);
      // Track 2: legacy is an independent client, never the control-plane pair/refs.
      expect(topo.legacyRunOps).not.toBe(cp);
      expect(topo.legacyRunOps.writer).not.toBe(cpWriter);
      expect(topo.newRunOps.writer).not.toBe(cpWriter);
      await topo.controlPlane.writer.$queryRawUnsafe("SELECT 1");
      await topo.legacyRunOps.writer.$queryRawUnsafe("SELECT 1");
      await topo.newRunOps.writer.$queryRawUnsafe("SELECT 1");
      const ver = await topo.newRunOps.writer.$queryRawUnsafe<Array<{ v: string }>>(
        "SELECT current_setting('server_version') AS v"
      );
      expect(ver[0].v.startsWith("17")).toBe(true); // new run-ops really is the dedicated box
      await cpWriter.$disconnect();
      await topo.legacyRunOps.writer.$disconnect();
      await topo.newRunOps.writer.$disconnect();
    } finally {
      await rds.stop();
      await ps.stop();
    }
  }, 120_000);

  it("split ON + legacySharesControlPlane: legacy reuses the CP pool, only the new DB opens a client", async () => {
    const rds = await new PostgreSqlContainer("docker.io/postgres:14").start();
    const ps = await new PostgreSqlContainer("docker.io/postgres:17").start();
    try {
      const cpWriter = buildWriterClient({ url: rds.getConnectionUri(), clientType: "cp" });
      const cp = { writer: cpWriter, replica: cpWriter };
      const legacyBuilds: string[] = [];
      const topo = selectRunOpsTopology(
        {
          splitEnabled: true,
          legacyUrl: rds.getConnectionUri(),
          legacyReplicaUrl: rds.getConnectionUri(),
          newUrl: ps.getConnectionUri(),
          legacySharesControlPlane: true,
        },
        {
          controlPlane: cp,
          buildNewWriter: (url, ct) => buildWriterClient({ url, clientType: ct }) as any,
          buildNewReplica: (url, ct) => buildReplicaClient({ url, clientType: ct }) as any,
          buildLegacyWriter: (url, ct) => {
            legacyBuilds.push(url);
            return buildWriterClient({ url, clientType: ct });
          },
          buildLegacyReplica: (url, ct) => {
            legacyBuilds.push(url);
            return buildReplicaClient({ url, clientType: ct });
          },
        }
      );
      expect(legacyBuilds).toHaveLength(0); // no redundant legacy pool against the shared server
      expect(topo.legacyRunOps).toBe(cp);
      expect(topo.legacyRunOps.writer).toBe(cpWriter);
      expect(topo.newRunOps.writer).not.toBe(cpWriter);
      await topo.legacyRunOps.writer.$queryRawUnsafe("SELECT 1"); // legacy queries run on the CP pool
      await topo.newRunOps.writer.$queryRawUnsafe("SELECT 1");
      await cpWriter.$disconnect();
      await topo.newRunOps.writer.$disconnect();
    } finally {
      await rds.stop();
      await ps.stop();
    }
  }, 120_000);
});

describe("eagerConnect", () => {
  it("a client built with eagerConnect: false opens no connection until its first query, even when metrics are collected", async () => {
    const pg = await new PostgreSqlContainer("docker.io/postgres:14").start();
    const url = pg.getConnectionUri();
    const observer = buildWriterClient({ url, clientType: "observer", connectionLimit: 1 });
    const clients = [observer];
    const backends = async () => {
      // Match our own application_name: the container's pg_isready health check probes every 250ms.
      const [row] = await observer.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND application_name = current_setting('application_name')`
      );
      return row.n;
    };
    try {
      const baseline = await backends();

      const lazyWriter = buildWriterClient({
        url,
        clientType: "lazy-writer",
        connectionLimit: 1,
        eagerConnect: false,
      });
      const lazyReplica = buildReplicaClient({
        url,
        clientType: "lazy-replica",
        connectionLimit: 1,
        eagerConnect: false,
      });
      clients.push(lazyWriter, lazyReplica);
      const collectedTypes = async () =>
        (await collectDatabaseClientMetrics()).map((metrics) => metrics.clientType);
      expect(await collectedTypes()).not.toContain("lazy-writer");
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await backends()).toBe(baseline);

      await lazyWriter.$queryRawUnsafe("SELECT 1");
      await lazyReplica.$queryRawUnsafe("SELECT 1");
      expect(await backends()).toBe(baseline + 2);
      expect(await collectedTypes()).toEqual(
        expect.arrayContaining(["lazy-writer", "lazy-replica"])
      );

      clients.push(buildWriterClient({ url, clientType: "eager-writer", connectionLimit: 1 }));
      await expect.poll(backends, { timeout: 5_000 }).toBe(baseline + 3);
    } finally {
      await Promise.all(clients.map((client) => client.$disconnect()));
      await pg.stop();
    }
  }, 60_000);
});

describe("runArchiveClients", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    // The archive's clients and the run-ops topology are process-wide singletons built from the environment.
    delete (globalThis as { __trigger_singletons?: unknown }).__trigger_singletons;
  });

  // The fixture's own database, and a separate database `archive` in its container, so an archive
  // client built or connected shows on that database alone.
  async function archiveDatabase(
    prisma: { $executeRawUnsafe: (sql: string) => Promise<number> },
    uri: string,
    name = "archive"
  ) {
    await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await prisma.$executeRawUnsafe(`CREATE DATABASE ${name}`);
    const archiveUrl = new URL(uri);
    archiveUrl.pathname = `/${name}`;
    return archiveUrl.toString();
  }

  // Records the datasource labels the clients' tagging puts on the active spans.
  function recordLabels() {
    trace.disable();
    context.disable();
    propagation.disable();
    const exporter = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    provider.register();
    const unregister = registerInstrumentations({
      tracerProvider: provider,
      instrumentations: [new PrismaInstrumentation()],
    });
    const tracer = provider.getTracer("archive-clients-test");
    return {
      // The distinct (datasource, client type) pairs set on any span while `fn` runs.
      async during(fn: () => Promise<unknown>) {
        exporter.reset();
        await tracer.startActiveSpan("caller", async (span) => {
          await fn();
          span.end();
        });
        const pairs = exporter
          .getFinishedSpans()
          .filter((s) => s.attributes["db.datasource"] !== undefined)
          .map((s) => `${s.attributes["db.datasource"]}/${s.attributes["db.client_type"]}`);
        return [...new Set(pairs)];
      },
      async shutdown() {
        unregister();
        await provider.shutdown();
        trace.disable();
        context.disable();
        propagation.disable();
      },
    };
  }

  // Imports db.server fresh with the environment set, recording what it prints while it loads.
  async function load(url: string, env: Record<string, string | undefined>) {
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DIRECT_URL", url);
    for (const name of [
      "CONTROL_PLANE_DATABASE_URL",
      "CONTROL_PLANE_DATABASE_READ_REPLICA_URL",
      "DATABASE_READ_REPLICA_URL",
      "RUN_OPS_DATABASE_URL",
      "RUN_OPS_DATABASE_READ_REPLICA_URL",
      "RUN_OPS_LEGACY_DATABASE_URL",
      "RUN_OPS_LEGACY_DATABASE_READ_REPLICA_URL",
      "RUN_OPS_SHARDS",
      "RUN_OPS_SPLIT_ENABLED",
      "RUN_ARCHIVE_DATABASE_URL",
      "RUN_ARCHIVE_DATABASE_READ_REPLICA_URL",
    ]) {
      vi.stubEnv(name, undefined);
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const db = await import("~/db.server");
    return { db, lines };
  }

  const namesArchive = (line: string) => /\/archive(\?|$|\s)/.test(line);

  async function archiveBackends(prisma: {
    $queryRawUnsafe: <T>(sql: string) => Promise<T>;
  }): Promise<number> {
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'archive'`
    );
    return row.n;
  }

  // Catches: archive clients built while no archive is configured.
  postgresTest("is undefined with no archive URL", async ({ postgresContainer }) => {
    const { db } = await load(postgresContainer.getConnectionUri(), {});
    expect(db.runArchiveClients()).toBeUndefined();
  });

  // Catches: archive clients built or connected at import, connected before their first query, built more than once, or a replica branded or split off with no replica URL.
  postgresTest(
    "builds the pair lazily, once, with the writer as its replica when no replica URL is set",
    async ({ postgresContainer, prisma }) => {
      const uri = postgresContainer.getConnectionUri();
      const archiveUrl = await archiveDatabase(prisma, uri);
      const { db, lines } = await load(uri, { RUN_ARCHIVE_DATABASE_URL: archiveUrl });
      expect(lines.filter(namesArchive)).toEqual([]);
      expect(await archiveBackends(prisma)).toBe(0);

      const clients = db.runArchiveClients();
      try {
        expect(clients).toBeDefined();
        // The positive control: building the pair prints its URL.
        expect(lines.filter(namesArchive).length).toBeGreaterThan(0);
        expect(db.runArchiveClients()).toBe(clients);
        expect(clients!.replica).toBe(clients!.writer);
        expect(isReadReplicaClient(clients!.writer)).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await archiveBackends(prisma)).toBe(0);

        await clients!.writer.$queryRawUnsafe("SELECT 1");
        await expect.poll(() => archiveBackends(prisma), { timeout: 5_000 }).toBe(1);
      } finally {
        await clients?.writer.$disconnect();
      }
    }
  );

  // Catches: an archive replica URL ignored or built on the writer's database, its client left unbranded, connected before its first query, labelled as another datasource, or sized with the writer's pool.
  postgresTest(
    "builds a separate replica on its own database: branded, lazy, labelled and sized as its own",
    async ({ postgresContainer, prisma }) => {
      const uri = postgresContainer.getConnectionUri();
      const archiveUrl = await archiveDatabase(prisma, uri, "archive");
      const replicaUrl = await archiveDatabase(prisma, uri, "archive_replica");
      const { db, lines } = await load(uri, {
        RUN_ARCHIVE_DATABASE_URL: archiveUrl,
        RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: replicaUrl,
        // Distinct sizes, so a client built with the other's pool size shows.
        DATABASE_CONNECTION_LIMIT: "7",
        RUN_OPS_DATABASE_READ_REPLICA_CONNECTION_LIMIT: "3",
      });
      const clients = db.runArchiveClients()!;
      const labels = recordLabels();
      const backends = async (name: string) => {
        const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = '${name}'`
        );
        return row.n;
      };
      const currentDatabase = async (client: typeof clients.writer) => {
        const [row] = await client.$queryRawUnsafe<{ name: string }[]>(
          "SELECT current_database() AS name"
        );
        return row.name;
      };
      try {
        expect(clients.replica).not.toBe(clients.writer);
        expect(isReadReplicaClient(clients.replica)).toBe(true);
        expect(isReadReplicaClient(clients.writer)).toBe(false);

        // The URL each client was built with carries its own pool size.
        const writerLines = lines.filter((l) => l.includes("run-ops prisma client to "));
        const replicaLines = lines.filter((l) => l.includes("run-ops read replica connection to "));
        expect(writerLines.filter((l) => /\/archive\?/.test(l))).toHaveLength(1);
        expect(replicaLines.filter((l) => /\/archive_replica\?/.test(l))).toHaveLength(1);
        expect(writerLines.find((l) => /\/archive\?/.test(l))).toMatch(
          /[?&]connection_limit=7(&|$|\s)/
        );
        expect(replicaLines.find((l) => /\/archive_replica\?/.test(l))).toMatch(
          /[?&]connection_limit=3(&|$|\s)/
        );

        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await backends("archive")).toBe(0);
        expect(await backends("archive_replica")).toBe(0);

        let name = "";
        expect(
          await labels.during(async () => {
            name = await currentDatabase(clients.writer);
          })
        ).toEqual(["archive-writer/archive-writer"]);
        expect(name).toBe("archive");
        await expect.poll(() => backends("archive"), { timeout: 5_000 }).toBe(1);
        expect(await backends("archive_replica")).toBe(0);

        expect(
          await labels.during(async () => {
            name = await currentDatabase(clients.replica);
          })
        ).toEqual(["archive-replica/archive-replica"]);
        expect(name).toBe("archive_replica");
        await expect.poll(() => backends("archive_replica"), { timeout: 5_000 }).toBe(1);
      } finally {
        await labels.shutdown();
        await clients.writer.$disconnect();
        await clients.replica.$disconnect();
      }
    }
  );

  // Catches: an archive client built without the infrastructure-error capture the run-ops clients have.
  postgresTest(
    "captures each archive client's infrastructure errors",
    async ({ postgresContainer }) => {
      const { db } = await load(postgresContainer.getConnectionUri(), {
        RUN_ARCHIVE_DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/archive",
        RUN_ARCHIVE_DATABASE_READ_REPLICA_URL:
          "postgresql://postgres:postgres@127.0.0.1:1/archive_replica",
      });
      // From the same module graph as the clients, so the logged mark is the one they set.
      const { infraErrorAlreadyLogged } = await import("~/utils/prismaErrors");
      const clients = db.runArchiveClients()!;
      try {
        for (const client of [clients.writer, clients.replica]) {
          const error = await client.$queryRawUnsafe("SELECT 1").then(
            () => undefined,
            (e: unknown) => e
          );
          expect(error).toBeDefined();
          expect(infraErrorAlreadyLogged(error)).toBe(true);
        }
      } finally {
        await clients.writer.$disconnect();
        await clients.replica.$disconnect();
      }
    }
  );

  // Catches: the run-ops clients built from the archive's client class, or the archive's from the run-ops class.
  postgresTest(
    "keeps the run-ops writer on the run-ops client class in split mode",
    async ({ postgresContainer, prisma }) => {
      const uri = postgresContainer.getConnectionUri();
      const archiveUrl = await archiveDatabase(prisma, uri);
      const { db } = await load(uri, {
        RUN_OPS_SPLIT_ENABLED: "true",
        RUN_OPS_DATABASE_URL: uri,
        RUN_OPS_LEGACY_DATABASE_URL: uri,
        RUN_ARCHIVE_DATABASE_URL: archiveUrl,
      });
      const clients = db.runArchiveClients()!;
      try {
        const runOps = db.runOpsNewPrismaClient as unknown as Record<string, unknown>;
        const archive = clients.writer as unknown as Record<string, unknown>;
        expect(runOps.taskRunAttempt).toBeDefined();
        expect(archive.taskRun).toBeDefined();
        expect(archive.taskRunAttempt).toBeUndefined();
      } finally {
        await clients.writer.$disconnect();
        await db.runOpsNewPrismaClient.$disconnect();
      }
    }
  );
});
