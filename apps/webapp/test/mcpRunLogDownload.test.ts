import { markReadReplicaClient } from "@internal/run-store";
import { ClickHouse, type TaskEventV2Input } from "@internal/clickhouse";
import { containerTestWithClickhouse, postgresTest } from "@internal/testcontainers";
import plugin from "@trigger.dev/rbac";
import { generateJWT } from "@trigger.dev/core/v3/jwt";
import type { PrismaClient } from "@trigger.dev/database";
import { MollifierBuffer } from "@trigger.dev/redis-worker";
import { Ratelimit } from "@upstash/ratelimit";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused",
    DIRECT_URL: "postgresql://unused:unused@localhost:5432/unused",
    MAGIC_LINK_SECRET: "magic-link-secret-for-tests",
    SESSION_SECRET: "session-secret-for-tests",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
    APP_ORIGIN: "https://app.test",
  });
});

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as Record<string | symbol, unknown>,
  rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
  repository: undefined as unknown,
}));

// db.server and the ClickHouse factory build their clients from env at import, before the
// containers exist, so both are pointed at the test's containers here.
vi.mock("~/db.server", async () => {
  const { Prisma } = await import("@trigger.dev/database");
  const db = new Proxy({}, { get: (_, prop) => mocks.db[prop] });
  return {
    $replica: db,
    prisma: db,
    runOpsNewPrisma: db,
    runOpsNewReplica: db,
    runOpsLegacyPrisma: db,
    runOpsLegacyReplica: db,
    sqlDatabaseSchema: Prisma.sql([`public`]),
  };
});
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: {
    getEventRepositoryForOrganization: async () => ({ key: "test", repository: mocks.repository }),
  },
}));
// The real RBAC plugin, bound to the container's database instead of the env one.
vi.mock("~/services/rbac.server", () => ({
  rbac: new Proxy(
    {},
    {
      get:
        (_, prop: string) =>
        (...args: unknown[]) =>
          mocks.rbac[prop](...args),
    }
  ),
}));

import type { McpIdentity } from "~/mcp/types";
import {
  createDownloadSlots,
  type DownloadSlots,
  handleRunLogDownload,
  mintRunLogDownloadToken,
  RUN_LOG_DOWNLOAD_AUDIENCE,
  RUN_LOG_DOWNLOAD_MAX_EVENTS,
  RUN_LOG_DOWNLOAD_TTL_SECONDS,
  runLogDownloadKey,
  runLogDownloadRateLimiter,
  runLogDownloadRedeemer,
  type RedeemLink,
  type RunLogDownloadLimiter,
} from "~/mcp/runLogDownload.server";
import { createRedisClient } from "~/redis.server";
import { TaskEventStore } from "~/v3/taskEventStore.server";
import { createRunLogDownloadTools } from "~/mcp/tools/runLogDownload.server";
import { loader as dashboardDownload } from "~/routes/resources.runs.$runParam.logs.download";
import { RateLimiter } from "~/services/rateLimiter.server";
import { commitSession, getSession } from "~/services/sessionStorage.server";
import { ClickhouseEventRepository } from "~/v3/eventRepository/clickhouseEventRepository.server";
import type { StreamedTraceEvent } from "~/v3/eventRepository/eventRepository.types";
import { exportTraceEvents, streamGzipText } from "~/v3/eventRepository/runTraceExport.server";
import { getTraceExportFormat } from "~/v3/eventRepository/traceExport.server";

const SECRET = "test-download-secret";
const EVENT_COUNT = 5;
const neverAborted = new AbortController().signal;

type Seeded = Awaited<ReturnType<typeof seed>>;

const clickhouseDate = (value: Date) => value.toISOString().replace("T", " ").replace("Z", "");

async function createRun(
  prisma: PrismaClient,
  env: { id: string; projectId: string; organizationId: string },
  overrides: Record<string, unknown> = {}
) {
  return prisma.taskRun.create({
    data: {
      friendlyId: uniqueId("run"),
      taskIdentifier: "my-task",
      payload: "{}",
      payloadType: "application/json",
      traceId: uniqueId("trace"),
      spanId: uniqueId("span"),
      queue: "task/my-task",
      runtimeEnvironmentId: env.id,
      environmentType: "PRODUCTION",
      projectId: env.projectId,
      organizationId: env.organizationId,
      status: "EXECUTING",
      taskEventStore: "clickhouse_v2",
      createdAt: new Date(Date.now() - 60_000),
      ...overrides,
    },
  });
}

async function seed(prisma: PrismaClient, clickhouseUrl: string, redisOptions: any, limit = 100) {
  mocks.db = prisma as unknown as Record<string | symbol, unknown>;
  markReadReplicaClient(prisma);
  mocks.rbac = plugin.create({ primary: prisma, replica: prisma }, { forceFallback: true }) as any;

  const a = await createTestOrgProjectWithMember(prisma);
  const b = await createTestOrgProjectWithMember(prisma);
  const envA = await createRuntimeEnvironment(prisma, {
    projectId: a.project.id,
    organizationId: a.organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  const envB = await createRuntimeEnvironment(prisma, {
    projectId: b.project.id,
    organizationId: b.organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  const run = await createRun(prisma, envA);
  const run2 = await createRun(prisma, envA);
  const runB = await createRun(prisma, envB);
  const sibling = await createRun(prisma, envA, { traceId: run.traceId });

  const clickhouse = new ClickHouse({ writerUrl: clickhouseUrl, readerUrl: clickhouseUrl });
  const repository = new ClickhouseEventRepository({ clickhouse, version: "v2" });
  mocks.repository = repository;

  const now = Date.now();
  const event = (
    i: number,
    kind: string,
    message: string,
    runId = run.friendlyId
  ): TaskEventV2Input => ({
    environment_id: envA.id,
    organization_id: a.organization.id,
    project_id: a.project.id,
    task_identifier: "my-task",
    run_id: runId,
    start_time: clickhouseDate(new Date(now + i)),
    duration: "1000000",
    trace_id: run.traceId,
    span_id: `span${i}`,
    parent_span_id: "",
    message,
    kind,
    status: "OK",
    attributes: { step: i },
    metadata: "{}",
    expires_at: clickhouseDate(new Date(now + 86_400_000)),
  });
  const [insertError] = await clickhouse.taskEventsV2.insert([
    ...Array.from({ length: EVENT_COUNT }, (_, i) => event(i, "LOG_INFO", `visible-${i}`)),
    event(EVENT_COUNT, "DEBUG_EVENT", "admin-only-debug"),
    event(EVENT_COUNT + 1, "LOG_INFO", "sibling-run-log", sibling.friendlyId),
  ]);
  if (insertError) throw insertError;

  const pat = `tr_pat_${uniqueId("tok")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId: a.user.id,
    },
  });
  const identity: McpIdentity = { kind: "pat", userId: a.user.id, tokenId: token.id };
  const request = new Request("https://api.trigger.dev/mcp", {
    headers: { Authorization: `Bearer ${pat}` },
  });
  const limiter = () =>
    new RateLimiter({
      redis: { ...redisOptions, tlsDisabled: true },
      keyPrefix: uniqueId("test-download"),
      limiter: Ratelimit.slidingWindow(limit, "1 m"),
    });
  const buffer = new MollifierBuffer({ redisOptions });
  const redis = createRedisClient("test-run-log-download", { ...redisOptions, tlsDisabled: true });

  const close = async () => {
    await Promise.all([
      (repository as any)._flushScheduler.shutdown(),
      (repository as any)._llmMetricsFlushScheduler.shutdown(),
      (repository as any)._otlpMetricsFlushScheduler.shutdown(),
    ]);
    await clickhouse.close();
    await buffer.close();
    await redis.quit();
  };

  const s = {
    a,
    run,
    run2,
    runB,
    envA,
    envB,
    identity,
    request,
    buffer,
    redis,
    redeem: runLogDownloadRedeemer(redis),
    slots: createDownloadSlots(10),
    downloadLimiter: limiter(),
    tool: createRunLogDownloadTools({
      secret: SECRET,
      mintLimiter: limiter(),
      getBuffer: () => buffer,
    })[0],
    close,
    scope: { projectRef: a.project.externalRef, environment: "prod" },
  };
  return s;
}

function download(
  s: Seeded,
  token: string,
  runId = s.run.friendlyId,
  options: {
    maxEvents?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    limiter?: RunLogDownloadLimiter;
    slots?: DownloadSlots;
    deadlineMs?: number;
    closeConnection?: () => void;
    redeem?: RedeemLink;
    method?: string;
  } = {}
) {
  const url = `https://app.test/api/v1/runs/${runId}/logs/download?token=${token}`;
  return handleRunLogDownload(new Request(url, { method: options.method }), runId, {
    secret: SECRET,
    limiter: options.limiter ?? s.downloadLimiter,
    slots: options.slots ?? s.slots,
    redeem: options.redeem ?? s.redeem,
    deadlineMs: options.deadlineMs,
    closeConnection: options.closeConnection,
    signal: options.signal ?? neverAborted,
    maxEvents: options.maxEvents,
    maxBytes: options.maxBytes,
    getBuffer: () => s.buffer,
  });
}

const privacyHeaders = (response: Response) => [
  response.status,
  response.headers.get("Cache-Control"),
  response.headers.get("Referrer-Policy"),
];

async function body(response: Response) {
  return gunzipSync(Buffer.from(await response.arrayBuffer())).toString("utf8");
}

const mint = (s: Seeded, overrides: Record<string, unknown> = {}, now?: Date) =>
  mintRunLogDownloadToken(
    SECRET,
    {
      runId: s.run.friendlyId,
      environmentId: s.envA.id,
      format: "log",
      identity: s.identity,
      ...overrides,
    } as any,
    now
  ).then((r) => r.token);

const [{ name: logDownloadTool }] = createRunLogDownloadTools({ secret: SECRET });

const expectNewLinkHint = (body: string) => {
  const again = "(new|another|again|fresh)";
  expect(body).toMatch(new RegExp(`\\b${RUN_LOG_DOWNLOAD_TTL_SECONDS}\\b\\s+seconds?`, "i"));
  expect(body).toMatch(
    new RegExp(
      `${logDownloadTool}[^.]{0,40}\\b${again}\\b|\\b${again}\\b[^.]{0,40}${logDownloadTool}`,
      "i"
    )
  );
};

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((c) => c.text).join("\n");

const callTool = (s: Seeded, args: Record<string, unknown>) =>
  s.tool.handler({ ...s.scope, ...args }, s.identity, s.request);

async function bufferRun(buffer: MollifierBuffer, env: { id: string; organizationId: string }) {
  const runId = `run_${uniqueId("b").replace(/-/g, "")}`;
  await buffer.accept({
    runId,
    envId: env.id,
    orgId: env.organizationId,
    payload: JSON.stringify({ taskIdentifier: "my-task", tags: [] }),
  });
  return runId;
}

async function exportQueries(url: string, traceId: string) {
  const inspector = new ClickHouse({ url, name: "inspector" });
  const [flushError] = await inspector.writer.command({
    name: "flush-logs",
    query: "SYSTEM FLUSH LOGS",
  })({});
  if (flushError) throw flushError;
  const [error, rows] = await inspector.reader.query({
    name: "read-export-queries",
    query: `SELECT query FROM system.query_log
      WHERE type = 'QueryFinish' AND query_kind = 'Select'
        AND has(tables, 'trigger_dev.task_events_v2') AND position(query, {traceId: String}) > 0`,
    params: z.object({ traceId: z.string() }),
    schema: z.object({ query: z.string() }),
  })({ traceId });
  await inspector.close();
  if (error) throw error;
  return rows.map((row) => row.query.match(/LIMIT \d+/)?.[0] ?? "no limit").sort();
}

describe("get_run_log_download", () => {
  containerTestWithClickhouse(
    "returns a link that downloads the run's log without debug events",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const result = await callTool(s, { runId: s.run.friendlyId, format: "jsonl" });
        expect(result.isError).toBeFalsy();
        const url = new URL(textOf(result).match(/https:\/\/\S+/)![0]);
        expect(url.pathname).toBe(`/api/v1/runs/${s.run.friendlyId}/logs/download`);

        const response = await download(s, url.searchParams.get("token")!);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
        const lines = (await body(response))
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        expect(lines.map((l) => l.message)).toEqual(
          Array.from({ length: EVENT_COUNT }, (_, i) => `visible-${i}`)
        );
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "refuses a run of another environment and a queued run, and stops minting past the limit",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions, 1);
      try {
        const foreign = await callTool(s, { runId: s.runB.friendlyId });
        expect(foreign.isError).toBe(true);
        expect(textOf(foreign).includes("was not found in the prod environment")).toBe(true);

        const queued = await callTool(s, { runId: await bufferRun(s.buffer, s.envA) });
        expect(textOf(queued).includes("has not started executing yet")).toBe(true);

        expect((await callTool(s, { runId: s.run.friendlyId })).isError).toBeFalsy();
        const limited = await callTool(s, { runId: s.run.friendlyId });
        expect(textOf(limited).includes("Too many log download links")).toBe(true);
      } finally {
        await s.close();
      }
    }
  );
});

describe("run log download route", () => {
  containerTestWithClickhouse(
    "refuses a link unless signature, key, audience, expiry and run all match",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const valid = await mint(s);
        const [header, payload, signature] = valid.split(".");
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        const resigned = (changes: Record<string, unknown>) =>
          [
            header,
            Buffer.from(JSON.stringify({ ...claims, ...changes })).toString("base64url"),
            signature,
          ].join(".");
        const signed = (secretKey: string, audience: string) =>
          generateJWT({
            secretKey,
            payload: { run: s.run.friendlyId, env: s.envA.id, fmt: "log" },
            expirationTime: "5m",
            audience,
          });

        const cases: Array<[string, string, string?]> = [
          ["expired", await mint(s, {}, new Date(Date.now() - 10 * 60_000))],
          ["other audience", await signed(runLogDownloadKey(SECRET), "https://api.trigger.dev")],
          ["raw session secret", await signed(SECRET, RUN_LOG_DOWNLOAD_AUDIENCE)],
          ["changed run id", resigned({ run: s.run2.friendlyId }), s.run2.friendlyId],
          ["changed format", resigned({ fmt: "markdown" })],
          ["link for another run", valid, s.run2.friendlyId],
        ];
        const statuses = [];
        for (const [name, token, runId] of cases) {
          statuses.push([name, ...privacyHeaders(await download(s, token, runId))]);
        }
        expect(statuses).toEqual(cases.map(([name]) => [name, 401, "no-store", "no-referrer"]));
        expect((await download(s, valid)).status).toBe(200);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "answers 404 for a run outside the token's environment and a note for a queued run",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const status = async (runId: string) =>
          (await download(s, await mint(s, { runId }), runId)).status;

        const foreign = s.runB.friendlyId;
        expect(
          privacyHeaders(await download(s, await mint(s, { runId: foreign }), foreign))
        ).toEqual([404, "no-store", "no-referrer"]);
        expect(await status(await bufferRun(s.buffer, s.envB))).toBe(404);

        const queuedRun = await bufferRun(s.buffer, s.envA);
        const queued = await download(s, await mint(s, { runId: queuedRun }), queuedRun);
        expect(await body(queued)).toContain("has not started executing yet");

        expect(await status(s.run.friendlyId)).toBe(200);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "caps the export in ClickHouse and marks only a trace longer than the cap",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const footer = async (maxEvents?: number) => {
          const lines = (await body(await download(s, await mint(s), undefined, { maxEvents })))
            .trim()
            .split("\n");
          return [
            lines.filter((l) => l.includes("visible-")).length,
            lines.filter((l) => l.startsWith("Truncated")),
          ];
        };

        expect(await footer(EVENT_COUNT)).toEqual([EVENT_COUNT, []]);
        expect(await footer(EVENT_COUNT - 1)).toEqual([
          EVENT_COUNT - 1,
          [`Truncated: this export stops at ${EVENT_COUNT - 1} events.`],
        ]);
        await footer();

        const tiny = await body(await download(s, await mint(s), undefined, { maxBytes: 10 }));
        expect(tiny).not.toContain("visible-");
        expect(tiny.trim()).toBe("Truncated: this export stops at 10 bytes.");

        expect(await exportQueries(clickhouseContainer.getConnectionUrl(), s.run.traceId)).toEqual(
          [
            `LIMIT ${EVENT_COUNT + 1}`,
            `LIMIT ${EVENT_COUNT}`,
            `LIMIT ${RUN_LOG_DOWNLOAD_MAX_EVENTS + 1}`,
            `LIMIT ${RUN_LOG_DOWNLOAD_MAX_EVENTS + 1}`,
          ].sort()
        );
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "stops after an aborted request and past the download limit",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions, 2);
      try {
        const closing = new AbortController();
        const closeWhileRedeeming: RedeemLink = async (...args) => {
          closing.abort();
          return s.redeem(...args);
        };
        const closed = await download(s, await mint(s), undefined, {
          signal: closing.signal,
          redeem: closeWhileRedeeming,
        });
        expect(await body(closed)).not.toContain("visible-");
        expect((await download(s, await mint(s))).status).toBe(200);
        const limited = await download(s, await mint(s));
        expect(privacyHeaders(limited)).toEqual([429, "no-store", "no-referrer"]);
        expectNewLinkHint(await limited.text());
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "refuses to mint or download when the rate limiter cannot reach Redis",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const unreachable = { host: "127.0.0.1", port: 1, tlsDisabled: true };
        const limiter = runLogDownloadRateLimiter(uniqueId("down"), unreachable);
        const [tool] = createRunLogDownloadTools({
          secret: SECRET,
          mintLimiter: runLogDownloadRateLimiter(uniqueId("mint"), unreachable),
        });
        const minted = await tool.handler(
          { ...s.scope, runId: s.run.friendlyId },
          s.identity,
          s.request
        );
        expect(textOf(minted).includes("Too many log download links")).toBe(true);
        expect((await download(s, await mint(s), undefined, { limiter })).status).toBe(429);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "redeems a link once and keeps the rate limit keys in one cluster slot",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const token = await mint(s);
        expect((await download(s, token)).status).toBe(200);
        expect((await download(s, token)).status).toBe(401);

        const prefix = uniqueId("tagged");
        const limiter = new RateLimiter({
          redis: { ...redisOptions, tlsDisabled: true },
          keyPrefix: prefix,
          limiter: Ratelimit.slidingWindow(10, "1 m"),
        });
        await download(s, await mint(s), undefined, { limiter });
        const keys = await s.redis.keys(`ratelimit:${prefix}:*`);
        expect(keys.length).toBeGreaterThan(0);
        expect(keys.every((key) => key.includes(`{${s.envA.id}}`))).toBe(true);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "holds a concurrency slot until the request closes or the deadline passes",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const slots = createDownloadSlots(1);
        const first = new AbortController();
        expect(
          (await download(s, await mint(s), undefined, { slots, signal: first.signal })).status
        ).toBe(200);
        const refused = await download(s, await mint(s), undefined, { slots });
        expect(privacyHeaders(refused)).toEqual([429, "no-store", "no-referrer"]);
        expectNewLinkHint(await refused.text());
        first.abort();

        let closed = 0;
        const stalled = await download(s, await mint(s), undefined, {
          slots,
          deadlineMs: 50,
          closeConnection: () => closed++,
        });
        expect(stalled.status).toBe(200);
        const until = Date.now() + 5_000;
        let next = await download(s, await mint(s), undefined, { slots });
        while (next.status === 429 && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          next = await download(s, await mint(s), undefined, { slots });
        }
        expect([next.status, closed]).toEqual([200, 1]);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "reads only the run's own events in its environment from the Postgres store",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const legacy = await createRun(prisma, s.envA, { taskEventStore: "taskEvent" });
        const other = await createRun(prisma, s.envA, {
          taskEventStore: "taskEvent",
          traceId: legacy.traceId,
        });
        const row = (
          env: { id: string; projectId: string; organizationId: string },
          runId: string,
          message: string
        ) => ({
          traceId: legacy.traceId,
          spanId: uniqueId("span"),
          serviceName: "test",
          serviceNamespace: "test",
          environmentId: env.id,
          environmentType: "PRODUCTION" as const,
          organizationId: env.organizationId,
          projectId: env.projectId,
          projectRef: "proj_test",
          runId,
          taskSlug: "my-task",
          properties: {},
          message,
          startTime: BigInt(Date.now()) * 1_000_000n,
          duration: 1_000_000n,
        });
        await prisma.taskEvent.createMany({
          data: [
            row(s.envA, legacy.friendlyId, "legacy-own"),
            row(s.envA, other.friendlyId, "legacy-other-run"),
            row(s.envB, legacy.friendlyId, "legacy-other-environment"),
          ],
        });

        const text = await body(
          await download(s, await mint(s, { runId: legacy.friendlyId }), legacy.friendlyId)
        );
        expect(text.match(/legacy-[a-z-]+/g)).toEqual(["legacy-own"]);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "does not start or finish a ClickHouse read once the request is gone",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const stream = (signal: AbortSignal) =>
          (mocks.repository as ClickhouseEventRepository)
            .streamTraceEvents(
              "taskEvent",
              s.envA.id,
              s.run.traceId,
              new Date(Date.now() - 120_000),
              undefined,
              { signal }
            )
            [Symbol.asyncIterator]();

        const before = await stream(AbortSignal.abort()).next();

        const controller = new AbortController();
        const pending = stream(controller.signal).next();
        setImmediate(() => controller.abort());
        const during = await pending.then(
          (result) => result.done,
          () => "aborted"
        );

        expect([before.done, during]).toEqual([true, "aborted"]);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "frees the concurrency slot on every early exit",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const afterwards = async (exit: (slots: DownloadSlots) => Promise<number>) => {
          const slots = createDownloadSlots(1);
          const status = await exit(slots);
          return [status, (await download(s, await mint(s), undefined, { slots })).status];
        };

        const closedBefore = await afterwards(async (slots) =>
          download(s, await mint(s), undefined, { slots, signal: AbortSignal.abort() }).then(
            (r) => r.status
          )
        );
        const closedDuringRedeem = await afterwards(async (slots) => {
          const controller = new AbortController();
          const redeem: RedeemLink = async (...args) => {
            controller.abort();
            return s.redeem(...args);
          };
          return download(s, await mint(s), undefined, {
            slots,
            redeem,
            signal: controller.signal,
          }).then((r) => r.status);
        });
        const redisDown = await afterwards(async (slots) =>
          download(s, await mint(s), undefined, {
            slots,
            redeem: async () => {
              throw new Error("redis down");
            },
          }).then((r) => r.status)
        );
        const usedLink = await afterwards(async (slots) => {
          const token = await mint(s);
          const first = new AbortController();
          await download(s, token, undefined, { slots, signal: first.signal });
          first.abort();
          return (await download(s, token, undefined, { slots })).status;
        });

        expect({ closedBefore, closedDuringRedeem, redisDown, usedLink }).toEqual({
          closedBefore: [499, 200],
          closedDuringRedeem: [200, 200],
          redisDown: [503, 200],
          usedLink: [401, 200],
        });
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "keeps a redeemed link refused past its expiry and never redeems on HEAD",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const token = await mint(s);
        const head = await download(s, token, undefined, { method: "HEAD" });
        expect(privacyHeaders(head)).toEqual([405, "no-store", "no-referrer"]);
        expect((await download(s, token)).status).toBe(200);

        const { jti } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
        const ttl = await s.redis.ttl(`mcp:run-log-download:used:${jti}`);
        expect(ttl).toBeGreaterThan(RUN_LOG_DOWNLOAD_TTL_SECONDS + 50);
        expect(ttl).toBeLessThanOrEqual(RUN_LOG_DOWNLOAD_TTL_SECONDS + 60);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "accepts a link for one minute after it is minted",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const statusIssuedAgo = async (ms: number) =>
          (await download(s, await mint(s, {}, new Date(Date.now() - ms)))).status;

        expect([
          await statusIssuedAgo(55_000),
          await statusIssuedAgo(60_000),
          await statusIssuedAgo(65_000),
        ]).toEqual([200, 401, 401]);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "leaves the Dashboard download complete, with debug events for an admin",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        await prisma.user.update({ where: { id: s.a.user.id }, data: { admin: true } });
        const session = await getSession();
        session.set("user", { userId: s.a.user.id });
        const cookie = (await commitSession(session)).split(";")[0];
        const response = (await dashboardDownload({
          request: new Request(
            `https://app.test/resources/runs/${s.run.friendlyId}/logs/download?showDebug=true`,
            { headers: { Cookie: cookie } }
          ),
          params: { runParam: s.run.friendlyId },
          context: {} as never,
        })) as Response;
        expect(response.status).toBe(200);
        const text = await body(response);
        expect(text.match(/visible-\d/g)).toHaveLength(EVENT_COUNT);
        expect(text).toContain("admin-only-debug");
        expect(text).toContain("sibling-run-log");
        expect(text).not.toContain("Truncated");
      } finally {
        await s.close();
      }
    }
  );
});

describe("export stream", () => {
  it("stops reading the source once the request is aborted", async () => {
    const total = 50_000;
    let pulled = 0;
    async function* source(): AsyncGenerator<StreamedTraceEvent> {
      for (; pulled < total;) {
        pulled++;
        yield {
          spanId: `s${pulled}`,
          parentSpanId: "",
          startTime: new Date(0),
          durationNs: 0,
          level: "INFO",
          message: "x".repeat(100),
          isError: false,
          propertiesText: "{}",
        };
      }
    }
    const controller = new AbortController();
    const context = { runFriendlyId: "run_x", traceId: "t" };
    const response = streamGzipText(
      exportTraceEvents(source(), getTraceExportFormat("log"), context, {
        signal: controller.signal,
      }),
      "run_x.txt"
    );

    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    while (!(await reader.read()).done);
    expect(pulled).toBeLessThan(total);
  });

  it("ends while the first read is still pending", async () => {
    const pending: AsyncIterable<StreamedTraceEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<StreamedTraceEvent>>(() => {}),
        return: async () => ({ done: true, value: undefined }),
      }),
    };
    const controller = new AbortController();
    const response = streamGzipText(
      exportTraceEvents(
        pending,
        getTraceExportFormat("log"),
        { runFriendlyId: "r", traceId: "t" },
        {
          signal: controller.signal,
        }
      ),
      "r.txt"
    );
    setTimeout(() => controller.abort(), 20);
    expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe("");
  }, 5_000);

  postgresTest("caps a Postgres trace read inside the query", async ({ prisma }) => {
    const traceId = uniqueId("trace");
    await prisma.taskEvent.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        traceId,
        spanId: `span${i}`,
        serviceName: "test",
        serviceNamespace: "test",
        environmentId: "env",
        environmentType: "PRODUCTION" as const,
        organizationId: "org",
        projectId: "project",
        projectRef: "proj_test",
        runId: "run",
        taskSlug: "my-task",
        properties: {},
        message: `row-${i}`,
        startTime: BigInt(i) * 1_000_000n,
        duration: 1_000_000n,
      })),
    });
    const fetched: number[] = [];
    const replica = {
      $queryRaw: (...args: Parameters<typeof prisma.$queryRaw>) =>
        prisma.$queryRaw(...args).then((rows) => {
          fetched.push((rows as unknown[]).length);
          return rows;
        }),
    };
    const store = new TaskEventStore(prisma as any, replica as any);
    const read = [];
    for await (const event of store.streamDetailedTraceEvents(
      "taskEvent",
      traceId,
      new Date(0),
      undefined,
      {
        limit: 3,
        pageSize: 2,
      }
    )) {
      read.push(event.message);
    }
    expect([read.length, fetched]).toEqual([3, [2, 1]]);
  });
});

describe("run log download link use", () => {
  containerTestWithClickhouse(
    "answers a queued run's link once",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const queuedRun = await bufferRun(s.buffer, s.envA);
        const token = await mint(s, { runId: queuedRun });
        expect(await body(await download(s, token, queuedRun))).toContain(
          "has not started executing yet"
        );
        expect((await download(s, token, queuedRun)).status).toBe(401);
      } finally {
        await s.close();
      }
    }
  );

  containerTestWithClickhouse(
    "answers every unusable link like a bad token, and serves a good one once",
    async ({ prisma, clickhouseContainer, redisOptions }) => {
      const s = await seed(prisma, clickhouseContainer.getConnectionUrl(), redisOptions);
      try {
        const organizationId = s.a.organization.id;
        const userId = s.a.user.id;
        const noop = async () => undefined;
        const answer = async (response: Response) => ({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
        const cases: Array<{
          name: string;
          revoke?: () => Promise<unknown>;
          restore?: () => Promise<unknown>;
          token?: () => Promise<string>;
        }> = [
          {
            name: "member removed",
            revoke: () => prisma.orgMember.deleteMany({ where: { organizationId, userId } }),
            restore: () =>
              prisma.orgMember.create({ data: { organizationId, userId, role: "ADMIN" } }),
          },
          {
            name: "organization MCP off",
            revoke: () =>
              prisma.mcpOrganizationPolicy.create({ data: { organizationId, allowMcp: false } }),
            restore: () => prisma.mcpOrganizationPolicy.deleteMany({ where: { organizationId } }),
          },
          {
            name: "remote MCP flag off",
            revoke: () =>
              prisma.organization.update({
                where: { id: organizationId },
                data: { featureFlags: { hasRemoteMcp: false } },
              }),
            restore: () =>
              prisma.organization.update({
                where: { id: organizationId },
                data: { featureFlags: { hasRemoteMcp: true } },
              }),
          },
          {
            name: "token revoked",
            revoke: () =>
              prisma.personalAccessToken.updateMany({
                where: { userId },
                data: { revokedAt: new Date() },
              }),
            restore: () =>
              prisma.personalAccessToken.updateMany({
                where: { userId },
                data: { revokedAt: null },
              }),
          },
          {
            name: "environment archived",
            revoke: () =>
              prisma.runtimeEnvironment.update({
                where: { id: s.envA.id },
                data: { archivedAt: new Date() },
              }),
            restore: () =>
              prisma.runtimeEnvironment.update({
                where: { id: s.envA.id },
                data: { archivedAt: null },
              }),
          },
          {
            name: "project deleted",
            revoke: () =>
              prisma.project.update({
                where: { id: s.a.project.id },
                data: { deletedAt: new Date() },
              }),
            restore: () =>
              prisma.project.update({ where: { id: s.a.project.id }, data: { deletedAt: null } }),
          },
          {
            name: "organization deleted",
            revoke: () =>
              prisma.organization.update({
                where: { id: organizationId },
                data: { deletedAt: new Date() },
              }),
            restore: () =>
              prisma.organization.update({
                where: { id: organizationId },
                data: { deletedAt: null },
              }),
          },
          {
            name: "no user claim",
            token: () =>
              generateJWT({
                secretKey: runLogDownloadKey(SECRET),
                payload: {
                  run: s.run.friendlyId,
                  env: s.envA.id,
                  fmt: "log",
                  jti: uniqueId("jti"),
                },
                expirationTime: Math.floor(Date.now() / 1000) + RUN_LOG_DOWNLOAD_TTL_SECONDS,
                audience: RUN_LOG_DOWNLOAD_AUDIENCE,
              }),
          },
          {
            name: "already used",
            token: async () => {
              const token = await mint(s);
              await (await download(s, token)).arrayBuffer();
              return token;
            },
          },
        ];

        const badToken = await answer(await download(s, "not-a-token"));
        expect(badToken.body).toBe("This download link is invalid or has expired.");
        const answers = [];
        for (const { name, revoke = noop, restore = noop, token = () => mint(s) } of cases) {
          const link = await token();
          await revoke();
          answers.push([name, await answer(await download(s, link))]);
          await restore();
        }
        expect(answers).toEqual(cases.map(({ name }) => [name, badToken]));

        const token = await mint(s);
        expect((await download(s, token)).status).toBe(200);
      } finally {
        await s.close();
      }
    }
  );
});
