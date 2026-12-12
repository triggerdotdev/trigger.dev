// Local MCP calls on the query API share the MCP lane only for a verified PAT-exchanged JWT that
// sends `x-trigger-source: mcp`. Real tokens in a real Postgres, minted through the real routes,
// and a real Redis limiter; ClickHouse is stubbed.
import type { PrismaClient } from "@trigger.dev/database";
import { generateJWT } from "@trigger.dev/core/v3/jwt";
import { containerTest } from "@internal/testcontainers";
import { Redis, type RedisOptions } from "ioredis";
import { describe, expect, onTestFinished, vi } from "vitest";
import { seedTestUserProject } from "./helpers/seedTestUserProject";

vi.setConfig({ testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  limiter: undefined as any,
  keys: [] as string[],
  signal: undefined as AbortSignal | undefined,
}));

vi.mock("~/services/httpAsyncStorage.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    getRequestAbortSignal: () => holder.signal ?? actual.getRequestAbortSignal(),
  };
});

vi.mock("~/db.server", async () => {
  const { boundedIn, Prisma } = await import("@trigger.dev/database");
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (holder.client as any)[prop];
        return typeof value === "function" ? value.bind(holder.client) : value;
      },
    }
  );
  return {
    prisma: client,
    $replica: client,
    boundedIn,
    Prisma,
    sqlDatabaseSchema: Prisma.sql([`public`]),
  };
});

vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      SESSION_SECRET: "test-session-secret-for-local-mcp-lane",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      APP_ORIGIN: "https://dashboard.example.test",
      RBAC_FORCE_FALLBACK: true,
      PERSONAL_ACCESS_TOKEN_EXPIRY_DAYS: [30, 90, 365],
      PERSONAL_ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS: 90,
      QUERY_CLICKHOUSE_MAX_EXECUTION_TIME: 10,
      QUERY_CLICKHOUSE_MAX_MEMORY_USAGE: 1_000_000,
      QUERY_CLICKHOUSE_MAX_AST_ELEMENTS: 50_000,
      QUERY_CLICKHOUSE_MAX_EXPANDED_AST_ELEMENTS: 500_000,
      QUERY_CLICKHOUSE_MAX_BYTES_BEFORE_EXTERNAL_GROUP_BY: 0,
      QUERY_CLICKHOUSE_MAX_RETURNED_ROWS: 1000,
      QUERY_MCP_CONCURRENCY_LIMIT: 3,
      QUERY_MCP_CONCURRENCY_MAX_WAIT_MS: 300,
      QUERY_MCP_CONCURRENCY_MAX_WAITERS: 5,
      QUERY_LOCAL_MCP_LANE_ENABLED: true,
      ALERTS_QUERY_CONCURRENCY_LIMIT: 3,
    }),
  };
});
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: {
    getClickhouseForOrganization: async () => ({
      reader: { queryWithStats: () => async () => [null, { rows: [], stats: {} }] },
    }),
  },
}));
vi.mock("~/services/platform.v3.server", () => ({ getLimit: async () => 30 }));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: (o: { key: string }) => (holder.keys.push(o.key), holder.limiter.acquire(o)),
    acquireWithin: (o: { key: string }) => (
      holder.keys.push(o.key),
      holder.limiter.acquireWithin(o)
    ),
    release: (o: unknown) => holder.limiter.release(o),
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 3,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));
vi.mock("~/services/queryService.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return { ...actual, executeQuery: vi.fn(actual.executeQuery) };
});

import { env } from "~/env.server";
import { action as queryAction } from "~/routes/api.v1.query";
import { action as envJwtAction } from "~/routes/api.v1.projects.$projectRef.$env.jwt";
import { action as publicJwtAction } from "~/routes/api.v1.auth.jwt";
import { action as userActorTokenAction } from "~/routes/api.v1.auth.user-actor-token";
import { logger } from "~/services/logger.server";
import { runScopedQuery } from "~/mcp/tools/query.server";
import { executeQuery } from "~/services/queryService.server";
import { RedisConcurrencyLimiter } from "~/services/redisConcurrencyLimiter.server";
import { createPersonalAccessToken } from "~/services/personalAccessToken.server";
import {
  publicTokenSecret,
  sourcePersonalAccessTokens,
} from "~/services/publicTokenSubject.server";
import { signPublicJwtActor } from "~/services/publicJwtActor.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";

const PREFIX = "qr-local-mcp";
const QUERY = "SELECT count() FROM runs";

async function post(handler: unknown, path: string, bearer: string, body: unknown, params = {}) {
  const response: Response = await (handler as any)({
    request: new Request(`https://api.example.test${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params,
    context: {},
  });
  return response;
}

async function setup(prisma: PrismaClient, redisOptions: RedisOptions) {
  holder.client = prisma;
  holder.keys = [];
  holder.signal = undefined;
  const limiter = new RedisConcurrencyLimiter({
    keyPrefix: PREFIX,
    redis: {
      host: redisOptions.host,
      port: redisOptions.port,
      username: redisOptions.username,
      password: redisOptions.password,
      tlsDisabled: true,
    },
  });
  holder.limiter = limiter;
  const redis = new Redis(redisOptions);
  onTestFinished(async () => {
    await (limiter["redis"] as Redis).quit();
    await redis.quit();
  });
  vi.mocked(executeQuery).mockClear();

  const { project, environment, user } = await seedTestUserProject(prisma);
  const pat = await createPersonalAccessToken({ name: "cli", userId: user.id, expiresInDays: 30 });
  const exchanged = await post(
    envJwtAction,
    `/api/v1/projects/${project.externalRef}/dev/jwt`,
    pat.token,
    { claims: { scopes: ["read:query"] } },
    { projectRef: project.externalRef, env: "dev" }
  );
  expect(exchanged.status).toBe(200);
  const patJwt = ((await exchanged.json()) as { token: string }).token;
  const uatResponse = await post(
    userActorTokenAction,
    "/api/v1/auth/user-actor-token",
    pat.token,
    {}
  );
  expect(uatResponse.status).toBe(200);
  const uat = ((await uatResponse.json()) as { token: string }).token;
  const uatExchanged = await post(
    envJwtAction,
    `/api/v1/projects/${project.externalRef}/dev/jwt`,
    uat,
    { claims: { scopes: ["read:query"] } },
    { projectRef: project.externalRef, env: "dev" }
  );
  expect(uatExchanged.status).toBe(200);
  const uatJwt = ((await uatExchanged.json()) as { token: string }).token;
  const minted = await post(publicJwtAction, "/api/v1/auth/jwt", environment.apiKey, {
    claims: { scopes: ["read:query"] },
  });
  expect(minted.status).toBe(200);
  const publicJwt = ((await minted.json()) as { token: string }).token;
  const forgedJwt = await generateJWT({
    secretKey: environment.apiKey,
    payload: {
      sub: environment.id,
      pub: true,
      scopes: ["read:query"],
      act: {
        sub: user.id,
        client: "personal-access-token",
        pat: sourcePersonalAccessTokens.encode(pat.id),
      },
    },
    expirationTime: "1h",
  });

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const agentActor = { sub: user.id, client: "dashboard-agent" };
  const noPatJwt = await generateJWT({
    secretKey: environment.apiKey,
    payload: {
      sub: environment.id,
      pub: true,
      scopes: ["read:query"],
      act: {
        ...agentActor,
        sig: signPublicJwtActor(publicTokenSecret(), agentActor, {
          environmentId: environment.id,
          expiresAt: exp,
          scopes: ["read:query"],
        }),
      },
    },
    expirationTime: exp,
  });
  const patActor = {
    sub: user.id,
    client: "personal-access-token",
    pat: sourcePersonalAccessTokens.encode(pat.id),
  };
  const wrongSigJwt = await generateJWT({
    secretKey: environment.apiKey,
    payload: {
      sub: environment.id,
      pub: true,
      scopes: ["read:query"],
      act: {
        ...patActor,
        sig: signPublicJwtActor(publicTokenSecret(), patActor, {
          environmentId: environment.id,
          expiresAt: exp + 1,
          scopes: ["read:query"],
        }),
      },
    },
    expirationTime: exp,
  });

  const query = async (bearer: string, source?: string) => {
    const response: Response = await (queryAction as any)({
      request: new Request("https://api.example.test/api/v1/query", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          ...(source === undefined ? {} : { "x-trigger-source": source }),
        },
        body: JSON.stringify({ query: QUERY }),
      }),
      params: {},
      context: {},
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const remote = () =>
    runScopedQuery(
      {
        id: environment.id,
        organizationId: environment.organizationId,
        projectId: project.id,
      } as AuthenticatedEnvironment,
      { query: QUERY, scope: "environment", period: "1h" }
    );
  const consumers = () => vi.mocked(executeQuery).mock.calls.map(([o]) => o.consumer);
  const hold = async (key: string, count: number) => {
    for (let i = 0; i < count; i++) {
      await limiter.acquire({ key, requestId: `held_${i}`, keyLimit: 100, globalLimit: 100 });
    }
  };
  return {
    redis,
    projectId: project.id,
    tokens: {
      patJwt,
      uatJwt,
      publicJwt,
      forgedJwt,
      wrongSigJwt,
      noPatJwt,
      secretKey: environment.apiKey,
    },
    query,
    remote,
    consumers,
    hold,
  };
}

function withEnv(values: Partial<Record<keyof typeof env, unknown>>) {
  const before = Object.fromEntries(Object.keys(values).map((k) => [k, (env as any)[k]]));
  Object.assign(env, values);
  onTestFinished(() => {
    Object.assign(env, before);
  });
}

describe("query API local MCP lane", () => {
  // Catches: the local MCP branch removed.
  containerTest(
    "a JWT exchanged from a PAT, directly or through its user-actor token, takes an mcp slot",
    async ({ prisma, redisOptions }) => {
      const { query, tokens, projectId, consumers } = await setup(prisma, redisOptions);

      const results = [await query(tokens.patJwt, "mcp"), await query(tokens.uatJwt, "mcp")];

      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(holder.keys).toEqual([`mcp:${projectId}`, `mcp:${projectId}`]);
      expect(consumers()).toEqual(["local_mcp", "local_mcp"]);
    }
  );

  // Catches: a loose source match; a secret key, a token without a PAT, or a forged actor let in.
  containerTest(
    "every other source or credential stays on the shared lane",
    async ({ prisma, redisOptions }) => {
      const { query, tokens, projectId, consumers } = await setup(prisma, redisOptions);
      const cases: Array<[string, string | undefined]> = [
        [tokens.patJwt, undefined],
        [tokens.patJwt, "MCP"],
        [tokens.patJwt, "mcp-remote"],
        [tokens.patJwt, "mcpx"],
        [tokens.secretKey, "mcp"],
        [tokens.publicJwt, "mcp"],
        [tokens.noPatJwt, "mcp"],
        [tokens.forgedJwt, "mcp"],
        [tokens.wrongSigJwt, "mcp"],
      ];

      const statuses = [];
      for (const [bearer, source] of cases) statuses.push((await query(bearer, source)).status);

      expect(statuses).toEqual(cases.map(() => 200));
      expect(holder.keys).toEqual(cases.map(() => projectId));
      expect(consumers()).toEqual(cases.map(() => "public_api"));
    }
  );

  // Catches: the flag or the MCP lane rollback ignored for local MCP.
  containerTest(
    "the flag and the lane limit both send local MCP to the shared lane",
    async ({ prisma, redisOptions }) => {
      const { query, remote, tokens, projectId, consumers } = await setup(prisma, redisOptions);

      withEnv({ QUERY_LOCAL_MCP_LANE_ENABLED: false });
      await query(tokens.patJwt, "mcp");
      await remote();
      withEnv({ QUERY_LOCAL_MCP_LANE_ENABLED: true, QUERY_MCP_CONCURRENCY_LIMIT: 0 });
      await query(tokens.patJwt, "mcp");
      await remote();

      expect(holder.keys).toEqual([projectId, `mcp:${projectId}`, projectId, projectId]);
      expect(consumers()).toEqual(["public_api", "remote_mcp", "public_api", "remote_mcp"]);
    }
  );

  // Catches: local MCP on a key of its own instead of the remote MCP slots and waiters.
  containerTest(
    "local and remote MCP share the same slots and waiters",
    async ({ prisma, redisOptions }) => {
      const { query, remote, tokens, projectId, redis, hold } = await setup(prisma, redisOptions);
      withEnv({ QUERY_MCP_CONCURRENCY_MAX_WAIT_MS: 2_000, QUERY_MCP_CONCURRENCY_MAX_WAITERS: 1 });
      await hold(`mcp:${projectId}`, 3);

      const waiting = remote();
      const deadline = Date.now() + 5_000;
      while ((await redis.zcard(`${PREFIX}:waiters:mcp:${projectId}`)) < 1) {
        if (Date.now() > deadline) throw new Error("remote MCP never waited");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const local = await query(tokens.patJwt, "mcp");
      await redis.zrem(`${PREFIX}:key:mcp:${projectId}`, "held_0");
      await waiting;

      expect(local.status).toBe(429);
      expect(vi.mocked(executeQuery).mock.results.length).toBe(2);
    }
  );

  // Catches: a refusal or wait timeout answered with anything but 429 { error }.
  containerTest(
    "a full global limit and a wait timeout answer 429",
    async ({ prisma, redisOptions }) => {
      const { query, tokens, projectId, redis, hold } = await setup(prisma, redisOptions);

      await hold(`mcp:${projectId}`, 3);
      const timedOut = await query(tokens.patJwt, "mcp");
      await redis.del(`${PREFIX}:key:mcp:${projectId}`);
      await redis.zadd(
        `${PREFIX}:global`,
        ...Array.from({ length: 100 }, (_, i) => [Date.now(), `other_${i}`]).flat()
      );
      const global = await query(tokens.patJwt, "mcp");

      expect([timedOut, global]).toEqual([
        { status: 429, body: { error: expect.stringContaining("try again later") } },
        { status: 429, body: { error: expect.stringContaining("try again later") } },
      ]);
    }
  );

  // Catches: a cancelled wait answered and logged as a bad query.
  containerTest(
    "a call that leaves while waiting gets 499 and no query error log",
    async ({ prisma, redisOptions }) => {
      const { query, tokens, projectId, hold } = await setup(prisma, redisOptions);
      const warn = vi.spyOn(logger, "warn");
      onTestFinished(() => {
        warn.mockRestore();
      });
      await hold(`mcp:${projectId}`, 3);
      holder.signal = AbortSignal.abort();

      const result = await query(tokens.patJwt, "mcp");

      expect(result).toEqual({
        status: 499,
        body: { error: "The query was cancelled before it started." },
      });
      expect(warn.mock.calls.filter(([m]) => m === "Query API error")).toEqual([]);
    }
  );
});
