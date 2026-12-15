import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type * as Database from "~/db.server";
import type * as HttpAsyncStorage from "~/services/httpAsyncStorage.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 120_000 });

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let httpAsyncStorage: typeof HttpAsyncStorage;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("SESSION_SECRET", "test-session-secret-for-env-var-create-only");
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
  httpAsyncStorage = await import("~/services/httpAsyncStorage.server");
}, 120_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

const listRoute = () => import("~/routes/api.v1.projects.$projectRef.envvars.$slug") as any;
const variableRoute = () =>
  import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name") as any;

type Environment = { id: string; slug: string; apiKey: string };

async function setup() {
  const prisma = database.prisma;
  const { organization, project } = await createTestOrgProjectWithMember(prisma);
  const environment = (type: "DEVELOPMENT" | "PRODUCTION", slug: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      slug,
    });
  const prod = await environment("PRODUCTION", "prod");
  const dev = await environment("DEVELOPMENT", "dev");

  async function send(
    route: Promise<any>,
    env: Environment,
    method: string,
    path: string,
    params: Record<string, string>,
    body?: unknown
  ) {
    const module = await route;
    const handler = method === "GET" ? module.loader : module.action;
    const url = `http://localhost/api/v1/projects/${project.externalRef}/envvars/${path}`;
    return httpAsyncStorage.runWithHttpContext(
      {
        requestId: `req_${Math.random().toString(36).slice(2, 8)}`,
        path: new URL(url).pathname,
        host: "localhost",
        method,
        abortController: new AbortController(),
      },
      () =>
        handler({
          request: new Request(url, {
            method,
            headers: {
              Authorization: `Bearer ${env.apiKey}`,
              "content-type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          params: { projectRef: project.externalRef, slug: env.slug, ...params },
          context: {},
        })
    );
  }

  const api = {
    create: (env: Environment, body: Record<string, unknown>) =>
      send(listRoute(), env, "POST", env.slug, {}, body),
    remove: (env: Environment, name: string) =>
      send(variableRoute(), env, "DELETE", `${env.slug}/${name}`, { name }),
    async valueOf(env: Environment, name: string) {
      const response = await send(variableRoute(), env, "GET", `${env.slug}/${name}`, { name });
      if (response.status !== 200) return undefined;
      return ((await response.json()) as { value: string }).value;
    },
  };

  return { prod, dev, api };
}

describe("POST /api/v1/projects/:ref/envvars/:slug with createOnly", () => {
  it("overrides an existing value by default", async () => {
    const { prod, api } = await setup();

    expect((await api.create(prod, { name: "API_URL", value: "one" })).status).toBe(200);
    expect((await api.create(prod, { name: "API_URL", value: "two" })).status).toBe(200);

    expect(await api.valueOf(prod, "API_URL")).toBe("two");
  });

  it("overrides an existing value when createOnly is false", async () => {
    const { prod, api } = await setup();

    expect((await api.create(prod, { name: "API_URL", value: "one" })).status).toBe(200);
    expect(
      (await api.create(prod, { name: "API_URL", value: "two", createOnly: false })).status
    ).toBe(200);

    expect(await api.valueOf(prod, "API_URL")).toBe("two");
  });

  it("creates a new name", async () => {
    const { prod, api } = await setup();

    const response = await api.create(prod, { name: "FRESH", value: "one", createOnly: true });

    expect(response.status).toBe(200);
    expect(await api.valueOf(prod, "FRESH")).toBe("one");
  });

  it("creates the value when the name only has a value in another environment", async () => {
    const { prod, dev, api } = await setup();

    expect((await api.create(dev, { name: "SHARED", value: "dev" })).status).toBe(200);
    const response = await api.create(prod, { name: "SHARED", value: "prod", createOnly: true });

    expect(response.status).toBe(200);
    expect(await api.valueOf(prod, "SHARED")).toBe("prod");
    expect(await api.valueOf(dev, "SHARED")).toBe("dev");
  });

  it("answers 409 and changes nothing when the value already exists", async () => {
    const { prod, api } = await setup();

    expect((await api.create(prod, { name: "TAKEN", value: "original" })).status).toBe(200);
    const response = await api.create(prod, { name: "TAKEN", value: "other", createOnly: true });

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("TAKEN");
    expect(await api.valueOf(prod, "TAKEN")).toBe("original");
  });

  it("lets exactly one of two concurrent creates of a new name win", async () => {
    const { prod, api } = await setup();

    for (let round = 0; round < 8; round++) {
      const name = `RACE_NEW_${round}`;
      const responses = await Promise.all([
        api.create(prod, { name, value: "a", createOnly: true }),
        api.create(prod, { name, value: "b", createOnly: true }),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const winner = responses[0].status === 200 ? "a" : "b";
      expect(await api.valueOf(prod, name)).toBe(winner);
    }
  });

  it("lets exactly one of two concurrent creates win when the name exists elsewhere", async () => {
    const { prod, dev, api } = await setup();

    for (let round = 0; round < 8; round++) {
      const name = `RACE_SHARED_${round}`;
      expect((await api.create(dev, { name, value: "dev" })).status).toBe(200);
      const responses = await Promise.all([
        api.create(prod, { name, value: "a", createOnly: true }),
        api.create(prod, { name, value: "b", createOnly: true }),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const winner = responses[0].status === 200 ? "a" : "b";
      expect(await api.valueOf(prod, name)).toBe(winner);
      expect(await api.valueOf(dev, name)).toBe("dev");
    }
  });
});

describe("DELETE /api/v1/projects/:ref/envvars/:slug/:name", () => {
  it("deletes an existing value", async () => {
    const { prod, api } = await setup();

    expect((await api.create(prod, { name: "GONE", value: "one" })).status).toBe(200);

    expect((await api.remove(prod, "GONE")).status).toBe(200);
    expect(await api.valueOf(prod, "GONE")).toBeUndefined();
  });

  it("answers 404 when the name has a value only in another environment", async () => {
    const { prod, dev, api } = await setup();

    expect((await api.create(dev, { name: "ELSEWHERE", value: "dev" })).status).toBe(200);

    expect((await api.remove(prod, "ELSEWHERE")).status).toBe(404);
    expect(await api.valueOf(dev, "ELSEWHERE")).toBe("dev");
  });

  it("answers 404 when the name does not exist in the project", async () => {
    const { prod, api } = await setup();

    expect((await api.remove(prod, "NEVER_EXISTED")).status).toBe(404);
  });

  it("answers 404 on a second delete of the same value", async () => {
    const { prod, api } = await setup();

    expect((await api.create(prod, { name: "ONCE", value: "one" })).status).toBe(200);
    expect((await api.remove(prod, "ONCE")).status).toBe(200);

    expect((await api.remove(prod, "ONCE")).status).toBe(404);
  });
});
