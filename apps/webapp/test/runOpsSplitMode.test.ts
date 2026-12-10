import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// @testcontainers/postgresql resolves because it is declared in apps/webapp/package.json.
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import {
  computeSplitEnabled,
  assertShardsRequireSplit,
} from "~/v3/runOpsMigration/splitMode.server";
import { probeDistinctDatabases } from "~/v3/runOpsMigration/distinctDbSentinel.server";

describe("computeSplitEnabled (pure)", () => {
  it("is OFF by default and never probes when the flag is off", async () => {
    const probe = vi.fn();
    const result = await computeSplitEnabled(
      { flagEnabled: false, legacyUrl: "postgres://a", newUrl: "postgres://b" },
      { probe }
    );
    expect(result).toBe(false);
    expect(probe).not.toHaveBeenCalled(); // self-host opens no second connection
  });

  it("stays single-DB when flag is on but URLs are missing", async () => {
    const probe = vi.fn();
    expect(await computeSplitEnabled({ flagEnabled: true }, { probe })).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it("enables split only when flag is on AND sentinel confirms distinct", async () => {
    const probe = vi.fn().mockResolvedValue({ distinct: true });
    expect(
      await computeSplitEnabled(
        { flagEnabled: true, legacyUrl: "postgres://a", newUrl: "postgres://b" },
        { probe }
      )
    ).toBe(true);
  });

  it("stays single-DB when sentinel reports NOT distinct", async () => {
    const probe = vi.fn().mockResolvedValue({ distinct: false, reason: "same DB" });
    expect(
      await computeSplitEnabled(
        { flagEnabled: true, legacyUrl: "postgres://a", newUrl: "postgres://b" },
        { probe }
      )
    ).toBe(false);
  });

  // Migration-family unreachability proof: with the flag off the gate returns false and
  // no probe runs. Downstream migration-family code is required to early-return on
  // !isSplitEnabled(); this unit proves the gate's value, each downstream unit's own test
  // proves it honors the gate. Split OFF collapsing to a single prisma/$replica pair with
  // no second connection opened depends on this no-probe behavior.
  it("is provably unreachable (no probe) when the flag is off", async () => {
    const probe = vi.fn();
    expect(
      await computeSplitEnabled(
        { flagEnabled: false, legacyUrl: "postgres://a", newUrl: "postgres://b" },
        { probe }
      )
    ).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("computeSplitEnabled shard targets", () => {
  const shardA = { key: "a", url: "postgres://shard-a" };
  const shardB = { key: "b", url: "postgres://shard-b" };

  it("probes the gen-1 pair only when no shard is configured", async () => {
    const probe = vi.fn().mockResolvedValue({ distinct: true });
    await computeSplitEnabled(
      { flagEnabled: true, legacyUrl: "postgres://a", newUrl: "postgres://b" },
      { probe }
    );
    expect(probe).toHaveBeenCalledWith(
      [
        { id: "legacy", url: "postgres://a" },
        { id: "new", url: "postgres://b" },
      ],
      expect.anything()
    );
  });

  it("appends one target per shard, keyed by shard id", async () => {
    const probe = vi.fn().mockResolvedValue({ distinct: true });
    await computeSplitEnabled(
      {
        flagEnabled: true,
        legacyUrl: "postgres://a",
        newUrl: "postgres://b",
        shards: [shardA, shardB],
      },
      { probe }
    );
    expect(probe).toHaveBeenCalledWith(
      [
        { id: "legacy", url: "postgres://a" },
        { id: "new", url: "postgres://b" },
        { id: "shard-a", url: "postgres://shard-a" },
        { id: "shard-b", url: "postgres://shard-b" },
      ],
      expect.anything()
    );
  });

  it("stays single-DB when a shard duplicates another store", async () => {
    const probe = vi.fn().mockResolvedValue({ distinct: false, reason: "same DB" });
    expect(
      await computeSplitEnabled(
        {
          flagEnabled: true,
          legacyUrl: "postgres://a",
          newUrl: "postgres://b",
          shards: [shardA],
        },
        { probe }
      )
    ).toBe(false);
  });

  it("never probes a shard when the flag is off", async () => {
    const probe = vi.fn();
    await computeSplitEnabled(
      {
        flagEnabled: false,
        legacyUrl: "postgres://a",
        newUrl: "postgres://b",
        shards: [shardA],
      },
      { probe }
    );
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("computeSplitEnabled archive target", () => {
  const legacy = { id: "legacy", url: "postgres://a" };
  const next = { id: "new", url: "postgres://b" };
  const shards = [
    { key: "a", url: "postgres://shard-a" },
    { key: "b", url: "postgres://shard-b" },
  ];
  const archive = { id: "archive", url: "postgres://archive" };

  // Catches: the archive probed when unconfigured or out of place, or probed with split mode off or a gen-1 URL missing.
  it.each([
    {
      name: "(a) no shard: the gen-1 pair, then the archive",
      config: {
        flagEnabled: true,
        legacyUrl: legacy.url,
        newUrl: next.url,
        archiveUrl: archive.url,
      },
      targets: [legacy, next, archive],
    },
    {
      name: "(b) two shards: the shards, then the archive, last",
      config: {
        flagEnabled: true,
        legacyUrl: legacy.url,
        newUrl: next.url,
        shards,
        archiveUrl: archive.url,
      },
      targets: [
        legacy,
        next,
        { id: "shard-a", url: "postgres://shard-a" },
        { id: "shard-b", url: "postgres://shard-b" },
        archive,
      ],
    },
    {
      name: "(c) split flag off: nothing is probed",
      config: {
        flagEnabled: false,
        legacyUrl: legacy.url,
        newUrl: next.url,
        shards,
        archiveUrl: archive.url,
      },
      targets: undefined,
    },
    {
      name: "(d) only the archive URL: nothing is probed",
      config: { flagEnabled: true, archiveUrl: archive.url },
      targets: undefined,
    },
    {
      name: "(d) the archive and the legacy URL only: nothing is probed",
      config: { flagEnabled: true, legacyUrl: legacy.url, archiveUrl: archive.url },
      targets: undefined,
    },
    {
      name: "(d) the archive and the run-ops URL only: nothing is probed",
      config: { flagEnabled: true, newUrl: next.url, archiveUrl: archive.url },
      targets: undefined,
    },
  ])("$name", async ({ config, targets }) => {
    const probe = vi.fn().mockResolvedValue({ distinct: true });
    const result = await computeSplitEnabled(config, { probe });
    if (targets) {
      expect(result).toBe(true);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledWith(targets, expect.anything());
    } else {
      expect(result).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  describe("with the real probe on one Postgres server", () => {
    let pg: StartedPostgreSqlContainer;
    const urls: Record<"legacy" | "runops" | "archive", string> = {
      legacy: "",
      runops: "",
      archive: "",
    };

    beforeAll(async () => {
      pg = await new PostgreSqlContainer("docker.io/postgres:17").start();
      const admin = new Client({ connectionString: pg.getConnectionUri() });
      await admin.connect();
      try {
        for (const name of ["legacy", "runops", "archive"] as const) {
          await admin.query(`CREATE DATABASE "${name}"`);
          const url = new URL(pg.getConnectionUri());
          url.pathname = `/${name}`;
          urls[name] = url.toString();
        }
      } finally {
        await admin.end();
      }
    }, 60_000);

    afterAll(async () => {
      await pg?.stop();
    }, 60_000);

    // Catches: an archive pointed at the legacy or run-ops database accepted at boot, or one on its own database refused.
    it.each([
      { archiveOn: "archive", expected: true },
      { archiveOn: "runops", expected: false },
      { archiveOn: "legacy", expected: false },
    ] as const)("the archive on $archiveOn gives $expected", async ({ archiveOn, expected }) => {
      const result = await computeSplitEnabled({
        flagEnabled: true,
        legacyUrl: urls.legacy,
        newUrl: urls.runops,
        archiveUrl: urls[archiveOn],
      });
      expect(result).toBe(expected);
    });

    // Catches: isSplitEnabled not passing the archive, or reading it from a setting other than RUN_ARCHIVE_DATABASE_URL.
    it.each([
      { archiveOn: undefined, expected: true },
      { archiveOn: "archive", expected: true },
      { archiveOn: "runops", expected: false },
    ] as const)(
      "isSplitEnabled with RUN_ARCHIVE_DATABASE_URL on $archiveOn gives $expected",
      async ({ archiveOn, expected }) => {
        const originalEnv = process.env;
        process.env = {
          ...originalEnv,
          RUN_OPS_SPLIT_ENABLED: "1",
          RUN_OPS_LEGACY_DATABASE_URL: urls.legacy,
          RUN_OPS_DATABASE_URL: urls.runops,
        };
        delete process.env.RUN_OPS_SHARDS;
        delete process.env.RUN_ARCHIVE_DATABASE_URL;
        if (archiveOn) {
          process.env.RUN_ARCHIVE_DATABASE_URL = urls[archiveOn];
        }
        vi.resetModules();
        try {
          const { isSplitEnabled } = await import("~/v3/runOpsMigration/splitMode.server");
          expect(await isSplitEnabled()).toBe(expected);
        } finally {
          process.env = originalEnv;
          vi.resetModules();
        }
      }
    );
  });
});

describe("assertShardsRequireSplit (pure)", () => {
  const owning = (key: string) => ({
    key,
    region: "local",
    url: `postgres://${key}`,
    replication: { slotName: `s_${key}`, publicationName: `p_${key}`, originGeneration: 2 },
  });
  const aliased = (key: string) => ({ key, region: "local", aliasOf: "new" as const });

  it("allows shards when the split flag is on", () => {
    expect(() =>
      assertShardsRequireSplit({ splitFlagEnabled: true, shards: [owning("a")] })
    ).not.toThrow();
  });

  it("allows the split flag off when no shard is configured", () => {
    expect(() => assertShardsRequireSplit({ splitFlagEnabled: false, shards: [] })).not.toThrow();
  });

  // Shards are only built on the split-on arm of selectRunOpsTopology, so configuring one while
  // the split flag is off silently drops it: no client, no leg, and any row already resident on
  // that database disappears from every list with no error.
  it("refuses to boot when a shard that owns a database is configured but the split flag is off", () => {
    expect(() =>
      assertShardsRequireSplit({ splitFlagEnabled: false, shards: [owning("a"), owning("b")] })
    ).toThrow(/RUN_OPS_SHARDS/);
  });

  it("names the dropped shards so the operator can see which ones they are", () => {
    expect(() =>
      assertShardsRequireSplit({ splitFlagEnabled: false, shards: [owning("a"), owning("b")] })
    ).toThrow(/a, b/);
  });

  // An aliased shard owns no database: it shares its target's client by reference, so its rows are
  // still read with the split off. Refusing to boot for one is a false positive.
  it("allows an alias-only config with the split flag off", () => {
    expect(() =>
      assertShardsRequireSplit({ splitFlagEnabled: false, shards: [aliased("a")] })
    ).not.toThrow();
  });

  it("refuses only for the owning shards when the config mixes both", () => {
    expect(() =>
      assertShardsRequireSplit({
        splitFlagEnabled: false,
        shards: [aliased("a"), owning("b")],
      })
    ).toThrow(/shard\(s\) b /);
  });
});

describe("distinct-DB sentinel (real Postgres)", () => {
  it("reports NOT distinct when both URLs hit the same physical cluster", async () => {
    const pg = await new PostgreSqlContainer("docker.io/postgres:14").start();
    try {
      const url = pg.getConnectionUri();
      const result = await probeDistinctDatabases(url, url);
      expect(result.distinct).toBe(false); // identical URL -> false-split prevented
    } finally {
      await pg.stop();
    }
  }, 60_000);

  it("reports distinct when URLs hit two separate clusters (legacy + new)", async () => {
    const legacy = await new PostgreSqlContainer("docker.io/postgres:14").start();
    const next = await new PostgreSqlContainer("docker.io/postgres:17").start();
    try {
      const result = await probeDistinctDatabases(
        legacy.getConnectionUri(),
        next.getConnectionUri()
      );
      expect(result.distinct).toBe(true);
    } finally {
      await legacy.stop();
      await next.stop();
    }
  }, 120_000);

  it("fails closed (single-DB) when a DB is unreachable", async () => {
    const result = await probeDistinctDatabases(
      "postgresql://nouser:nopass@127.0.0.1:1/none",
      "postgresql://nouser:nopass@127.0.0.1:2/none"
    );
    expect(result.distinct).toBe(false);
  }, 30_000);
});
