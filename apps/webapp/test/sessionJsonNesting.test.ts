import { describe, expect, vi } from "vitest";

// Drives the real session create and update routes against a real Postgres with JSON nested past
// what Prisma can write to a Json column.
const H = vi.hoisted(() => ({ prisma: undefined as any, environment: undefined as any }));

vi.mock("~/db.server", () => {
  const db = new Proxy(
    {},
    {
      get: (_target, key) => {
        const value = H.prisma[key];
        return typeof value === "function" ? value.bind(H.prisma) : value;
      },
    }
  );
  return { prisma: db, $replica: db };
});
vi.mock("~/services/rbac.server", () => ({
  rbac: {
    authenticateBearer: async () => ({
      ok: true,
      environment: H.environment,
      subject: { type: "private" },
      ability: { can: () => true, canSuper: () => true },
      jwt: undefined,
    }),
  },
}));
vi.mock("~/services/realtime/sessionRunManager.server", () => ({
  ensureRunForSession: async () => ({ runId: "run_internal", pendingVersion: false }),
}));
vi.mock("~/v3/runStore.server", () => ({
  runStore: { findRun: async () => ({ friendlyId: "run_1" }) },
}));
vi.mock("~/services/realtime/mintSessionToken.server", () => ({
  mintSessionToken: async () => "token",
}));

import { setupAuthenticatedEnvironment } from "@internal/run-engine/tests";
import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { action as createAction } from "~/routes/api.v1.sessions";
import { action as updateAction } from "~/routes/api.v1.sessions.$session";
import { captureInfrastructureErrors } from "~/utils/prismaErrors";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Arrays nest 2 bytes a level, so 5,000 levels fit the 32KB body limit.
const nested = (depth: number) => "[".repeat(depth) + "0" + "]".repeat(depth);

function request(url: string, method: string, raw: string) {
  return new Request(url, {
    method,
    headers: {
      Authorization: "Bearer tr_prod_1",
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
    },
    body: raw,
  });
}

const create = (raw: string) =>
  createAction({
    request: request("http://localhost/api/v1/sessions", "POST", raw),
    params: {},
    context: {},
  } as any) as Promise<Response>;

const update = (session: string, raw: string) =>
  updateAction({
    request: request(`http://localhost/api/v1/sessions/${session}`, "PATCH", raw),
    params: { session },
    context: {},
  } as any) as Promise<Response>;

const createBody = (basePayload: string, metadata?: string) =>
  `{"type":"chat.agent","taskIdentifier":"agent","triggerConfig":{"basePayload":{"x":${basePayload}}}${
    metadata ? `,"metadata":{"x":${metadata}}` : ""
  }}`;

// Two failure modes: Prisma's query engine refuses JSON nested past ~120 levels, and its
// argument serializer overflows the stack past a few thousand.
const TOO_DEEP = [130, 5_000];

describe("session JSON nesting", () => {
  // Catches: a deep basePayload or metadata failed the session insert in Prisma, which the route
  // logged as an error and answered with a 500.
  containerTest(
    "create answers 400 for a too deeply nested basePayload or metadata and writes nothing",
    async ({ prisma }) => {
      H.prisma = prisma;
      H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

      for (const depth of TOO_DEEP) {
        for (const body of [createBody(nested(depth)), createBody("0", nested(depth))]) {
          const response = await create(body);
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({
            error: "triggerConfig.basePayload or metadata is too deeply nested",
          });
        }
      }
      expect(await prisma.session.count()).toBe(0);

      // Below Prisma's limit a session still saves as before.
      const response = await create(createBody(nested(100), nested(100)));
      expect(response.status).toBe(201);
      expect(await prisma.session.count()).toBe(1);
    }
  );

  // Catches: a deep metadata failed the session update in Prisma, which answered a 500.
  containerTest(
    "update answers 400 for too deeply nested metadata and leaves the session unchanged",
    async ({ prisma }) => {
      H.prisma = prisma;
      H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const created = await create(createBody("0", "1"));
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      for (const depth of TOO_DEEP) {
        const response = await update(id, `{"metadata":{"x":${nested(depth)}}}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "metadata is too deeply nested" });
      }
      expect((await prisma.session.findFirstOrThrow()).metadata).toEqual({ x: 1 });

      const response = await update(id, `{"metadata":{"x":${nested(100)}}}`);
      expect(response.status).toBe(200);
    }
  );
});

// Prisma takes an object with decimal.js's tag for a Decimal and throws a TypeError. The webapp's
// client has query extensions, so Prisma clones the arguments first, and the clone throws on a tag
// at any depth, under "$type" too.
describe("session JSON with decimal.js's tag", () => {
  const tag = `{"toStringTag":"[object Decimal]"}`;
  const tagged = [tag, `[${tag}]`, `{"$type":"x","a":${tag}}`];
  // The client the webapp writes through.
  const webappClient = (prisma: PrismaClient) => captureInfrastructureErrors(prisma);

  // Catches: the tag in basePayload or metadata failed the session insert, answered with a 500.
  containerTest("create answers 400 and writes nothing", async ({ prisma }) => {
    H.prisma = webappClient(prisma);
    H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

    for (const value of tagged) {
      for (const body of [createBody(value), createBody("0", value)]) {
        const response = await create(body);
        expect(response.status, body).toBe(400);
        expect(await response.json()).toEqual({
          error: "triggerConfig.basePayload or metadata is not valid JSON for storage",
        });
      }
    }
    expect(await prisma.session.count()).toBe(0);
  });

  // Catches: the tag in metadata failed the session update, answered with a 500.
  containerTest("update answers 400 and leaves the session unchanged", async ({ prisma }) => {
    H.prisma = webappClient(prisma);
    H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    const created = await create(createBody("0", "1"));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    for (const value of tagged) {
      const response = await update(id, `{"metadata":{"x":${value}}}`);
      expect(response.status, value).toBe(400);
      expect(await response.json()).toEqual({ error: "metadata is not valid JSON for storage" });
    }
    expect((await prisma.session.findFirstOrThrow()).metadata).toEqual({ x: 1 });
  });
});

// Postgres refuses a NUL character in jsonb and text; the query engine refuses a lone UTF-16
// surrogate before any SQL. Written as JSON escapes, as a caller sends them.
describe("session text the database can't store", () => {
  const bad = ['"\\u0000"', '"a\\ud800"', '{"\\u0000":1}', '{"\\udc00":1}'];
  const webappClient = (prisma: PrismaClient) => captureInfrastructureErrors(prisma);

  // Catches: a NUL or a lone surrogate in basePayload, metadata or tags failed the session insert,
  // answered with a 500.
  containerTest("create answers 400 and writes nothing", async ({ prisma }) => {
    H.prisma = webappClient(prisma);
    H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

    for (const value of bad) {
      for (const body of [createBody(value), createBody("0", value)]) {
        const response = await create(body);
        expect(response.status, body).toBe(400);
        expect(await response.json()).toEqual({
          error: "triggerConfig.basePayload or metadata is not valid JSON for storage",
        });
      }
    }
    for (const tag of ['"a\\u0000"', '"a\\ud800"']) {
      const body = createBody("0").replace(/}$/, `,"tags":[${tag}]}`);
      const response = await create(body);
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({
        error: "Request contains a NUL character or an unpaired surrogate, which can't be stored",
      });
    }
    expect(await prisma.session.count()).toBe(0);

    // A valid surrogate pair saves.
    const response = await create(createBody('"\\ud83d\\ude00"', '"\\ud83d\\ude00"'));
    expect(response.status).toBe(201);
    expect((await prisma.session.findFirstOrThrow()).metadata).toEqual({ x: "😀" });
  });

  // Catches: a NUL or a lone surrogate in metadata failed the session update, answered with a 500.
  containerTest("update answers 400 and leaves the session unchanged", async ({ prisma }) => {
    H.prisma = webappClient(prisma);
    H.environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    const created = await create(createBody("0", "1"));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    for (const value of bad) {
      const response = await update(id, `{"metadata":{"x":${value}}}`);
      expect(response.status, value).toBe(400);
      expect(await response.json()).toEqual({ error: "metadata is not valid JSON for storage" });
    }
    expect((await prisma.session.findFirstOrThrow()).metadata).toEqual({ x: 1 });

    const response = await update(id, `{"metadata":{"x":"\\ud83d\\ude00"}}`);
    expect(response.status).toBe(200);
    expect((await prisma.session.findFirstOrThrow()).metadata).toEqual({ x: "😀" });
  });
});
