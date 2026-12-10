import { afterEach, describe, expect, it, vi } from "vitest";

const originalEnv = process.env;

const requiredEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  DIRECT_URL: "postgresql://test:test@localhost:5432/test",
  SESSION_SECRET: "test-session-secret",
  MAGIC_LINK_SECRET: "test-magic-link-secret",
  ENCRYPTION_KEY: "test-encryption-keeeeey-32-bytes",
  CLICKHOUSE_URL: "http://localhost:8123",
  DEPLOY_REGISTRY_HOST: "registry.example.com",
  MANAGED_WORKER_SECRET: "test-managed-worker-secret",
};

describe("webapp environment secrets", () => {
  afterEach(() => {
    process.env = originalEnv;
    vi.resetModules();
  });

  it.each(["SESSION_SECRET", "MAGIC_LINK_SECRET", "ENCRYPTION_KEY", "MANAGED_WORKER_SECRET"])(
    "requires %s to be explicitly set",
    async (key) => {
      process.env = { ...requiredEnv };
      delete process.env[key];

      await expect(import("../app/env.server")).rejects.toThrow(key);
    }
  );

  it.each(["SESSION_SECRET", "MAGIC_LINK_SECRET", "ENCRYPTION_KEY", "MANAGED_WORKER_SECRET"])(
    "rejects an empty %s",
    async (key) => {
      process.env = { ...requiredEnv, [key]: "" };

      await expect(import("../app/env.server")).rejects.toThrow(key);
    }
  );

  it.each([
    ["SESSION_SECRET", "2818143646516f6fffd707b36f334bbb"],
    ["MAGIC_LINK_SECRET", "44da78b7bbb0dfe709cf38931d25dcdd"],
    ["ENCRYPTION_KEY", "f686147ab967943ebbe9ed3b496e465a"],
    ["MANAGED_WORKER_SECRET", "managed-secret"],
    ["MANAGED_WORKER_SECRET", "447c29678f9eaf289e9c4b70d3dd8a7f"],
  ])("rejects the known-insecure default value for %s", async (key, insecureValue) => {
    process.env = { ...requiredEnv, [key]: insecureValue };

    await expect(import("../app/env.server")).rejects.toThrow(key);
  });

  it("accepts explicitly configured secrets", async () => {
    process.env = { ...requiredEnv };

    const { env } = await import("../app/env.server");

    expect(env.SESSION_SECRET).toBe(requiredEnv.SESSION_SECRET);
    expect(env.MAGIC_LINK_SECRET).toBe(requiredEnv.MAGIC_LINK_SECRET);
    expect(env.ENCRYPTION_KEY).toBe(requiredEnv.ENCRYPTION_KEY);
    expect(env.MANAGED_WORKER_SECRET).toBe(requiredEnv.MANAGED_WORKER_SECRET);
  });

  it("allows a known-insecure default when ALLOW_INSECURE_DEFAULT_SECRETS is set", async () => {
    process.env = {
      ...requiredEnv,
      ALLOW_INSECURE_DEFAULT_SECRETS: "1",
      ENCRYPTION_KEY: "f686147ab967943ebbe9ed3b496e465a",
      MANAGED_WORKER_SECRET: "managed-secret",
    };

    const { env } = await import("../app/env.server");

    expect(env.ENCRYPTION_KEY).toBe("f686147ab967943ebbe9ed3b496e465a");
    expect(env.MANAGED_WORKER_SECRET).toBe("managed-secret");
  });

  it("still rejects an empty secret even with ALLOW_INSECURE_DEFAULT_SECRETS", async () => {
    process.env = { ...requiredEnv, ALLOW_INSECURE_DEFAULT_SECRETS: "1", SESSION_SECRET: "" };

    await expect(import("../app/env.server")).rejects.toThrow("SESSION_SECRET");
  });

  it("requires GitHub App OAuth credentials to be configured together", async () => {
    process.env = {
      ...requiredEnv,
      GITHUB_APP_ENABLED: "1",
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: "private-key",
      GITHUB_APP_WEBHOOK_SECRET: "webhook-secret",
      GITHUB_APP_SLUG: "test-app",
      GITHUB_APP_CLIENT_ID: "client-id",
    };

    await expect(import("../app/env.server")).rejects.toThrow(
      "GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET must be configured together"
    );
  });

  it("accepts a complete GitHub App OAuth configuration", async () => {
    process.env = {
      ...requiredEnv,
      GITHUB_APP_ENABLED: "1",
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: "private-key",
      GITHUB_APP_WEBHOOK_SECRET: "webhook-secret",
      GITHUB_APP_SLUG: "test-app",
      GITHUB_APP_CLIENT_ID: "client-id",
      GITHUB_APP_CLIENT_SECRET: "client-secret",
    };

    const { env } = await import("../app/env.server");

    expect(env.GITHUB_APP_CLIENT_ID).toBe("client-id");
    expect(env.GITHUB_APP_CLIENT_SECRET).toBe("client-secret");
  });

  it("defaults the snapshot store completed-state TTL to 4 days", async () => {
    process.env = { ...requiredEnv };

    const { env } = await import("../app/env.server");

    expect(env.RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS).toBe(4 * 24 * 60 * 60 * 1_000);
  });

  it("reads the snapshot store completed-state TTL from the environment", async () => {
    process.env = { ...requiredEnv, RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS: "3600000" };

    const { env } = await import("../app/env.server");

    expect(env.RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS).toBe(3_600_000);
  });

  it("rejects a non-positive snapshot store completed-state TTL", async () => {
    process.env = { ...requiredEnv, RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS: "0" };

    await expect(import("../app/env.server")).rejects.toThrow(
      "RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS"
    );
  });

  // Catches: an archive setting that parses unlike the run-ops ones, or a retention default other than 30 days.
  it.each([
    {
      name: "with none set, the URLs are unset and retention is 30 days",
      set: {},
      expected: {
        RUN_ARCHIVE_DATABASE_URL: undefined,
        RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: undefined,
        RUN_ARCHIVE_RETENTION_MS: 2_592_000_000,
      },
    },
    {
      name: "reads the retention from the environment",
      set: { RUN_ARCHIVE_RETENTION_MS: "3600000" },
      expected: { RUN_ARCHIVE_RETENTION_MS: 3_600_000 },
    },
    {
      name: "rejects a non-positive retention",
      set: { RUN_ARCHIVE_RETENTION_MS: "0" },
      rejects: "RUN_ARCHIVE_RETENTION_MS",
    },
    {
      name: "rejects a fractional retention",
      set: { RUN_ARCHIVE_RETENTION_MS: "1.5" },
      rejects: "RUN_ARCHIVE_RETENTION_MS",
    },
    {
      name: "reads the writer URL",
      set: { RUN_ARCHIVE_DATABASE_URL: "postgresql://test:test@localhost:5432/archive" },
      expected: { RUN_ARCHIVE_DATABASE_URL: "postgresql://test:test@localhost:5432/archive" },
    },
    {
      name: "rejects an invalid writer URL",
      set: { RUN_ARCHIVE_DATABASE_URL: "not a url" },
      rejects: "RUN_ARCHIVE_DATABASE_URL",
    },
    {
      name: "reads the replica URL",
      set: {
        RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: "postgresql://test:test@localhost:5432/archive",
      },
      expected: {
        RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: "postgresql://test:test@localhost:5432/archive",
      },
    },
    {
      name: "rejects an invalid replica URL",
      set: { RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: "not a url" },
      rejects: "RUN_ARCHIVE_DATABASE_READ_REPLICA_URL",
    },
  ])("archive settings: $name", async ({ set, expected, rejects }) => {
    process.env = { ...requiredEnv, NODE_ENV: "test" as const, ...set };

    if (rejects) {
      await expect(import("../app/env.server")).rejects.toThrow(rejects);
      return;
    }

    const { env } = await import("../app/env.server");

    expect({
      RUN_ARCHIVE_DATABASE_URL: env.RUN_ARCHIVE_DATABASE_URL,
      RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: env.RUN_ARCHIVE_DATABASE_READ_REPLICA_URL,
      RUN_ARCHIVE_RETENTION_MS: env.RUN_ARCHIVE_RETENTION_MS,
    }).toMatchObject(expected ?? {});
  });
});
