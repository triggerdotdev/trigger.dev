import { createStandalonePostgresContainer } from "@internal/testcontainers";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { createReadableStreamFromReadable } from "@remix-run/node";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Database from "~/db.server";
import type * as HttpAsyncStorage from "~/services/httpAsyncStorage.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import type * as Repository from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  enrollProxyOnlyValue,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_ONLY = { runs: true, builds: false };

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let httpAsyncStorage: typeof HttpAsyncStorage;
let repositoryModule: typeof Repository;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("DIRECT_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
  httpAsyncStorage = await import("~/services/httpAsyncStorage.server");
  repositoryModule =
    await import("~/v3/environmentVariables/environmentVariablesRepository.server");
}, 120_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

async function setup() {
  const prisma = database.prisma;
  const { user, organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const environment = (type: RuntimeEnvironmentType, slug: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      slug,
      orgMemberId: type === "DEVELOPMENT" ? orgMember.id : null,
    });
  const branchOf = async (parentEnvironmentId: string, name: string) => {
    const branch = await environment("PREVIEW", `preview-${name}`);
    return prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId, branchName: name },
    });
  };
  const repository = new repositoryModule.EnvironmentVariablesRepository(prisma, database.$replica);

  async function set(
    environmentId: string,
    key: string,
    value: string,
    availability?: EnvironmentVariableAvailability
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds: [environmentId],
      variables: [{ key, value }],
      availability,
      lastUpdatedBy: { type: "user", userId: user.id },
    });
    if (!result.success) throw new Error(result.error);
  }

  async function toVault(environmentId: string, key: string) {
    const variable = await prisma.environmentVariable.findFirstOrThrow({
      where: { projectId: project.id, key },
    });
    await enrollProxyOnlyValue(prisma, {
      environmentId,
      variableId: variable.id,
      allowedHosts: ["api.example.com"],
    });
  }

  async function keyWith(environmentId: string, scopes: string[]) {
    const key = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        name: scopes.join(" "),
        keyHash: createHash("sha256").update(key).digest("hex"),
        lastFour: key.slice(-4),
        runtimeEnvironmentId: environmentId,
        createdByUserId: user.id,
        scopes,
      },
    });
    return key;
  }

  async function deployment(environmentId: string) {
    const id = randomBytes(8).toString("hex");
    return prisma.workerDeployment.create({
      data: {
        projectId: project.id,
        environmentId,
        friendlyId: `deployment_${id}`,
        shortCode: id,
        version: id,
        contentHash: "hash",
      },
    });
  }

  async function stored(deploymentId: string) {
    return prisma.workerDeployment.findFirstOrThrow({
      where: { id: deploymentId },
      select: { syncSkippedEnvVars: true },
    });
  }

  return { project, environment, branchOf, set, toVault, keyWith, deployment, stored };
}

async function callAction(request: Request, deploymentId: string): Promise<Response> {
  const { action } = await import("~/routes/api.v1.deployments.$deploymentId.build-env-var-report");
  try {
    return await httpAsyncStorage.runWithHttpContext(
      {
        requestId: `req_${randomBytes(4).toString("hex")}`,
        path: new URL(request.url).pathname,
        host: "localhost",
        method: request.method,
        abortController: new AbortController(),
      },
      () => action({ request, params: { deploymentId }, context: {} })
    );
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const reportPath = (deploymentId: string) =>
  `/api/v1/deployments/${deploymentId}/build-env-var-report`;

async function report(
  deploymentId: string,
  apiKey: string,
  body: unknown,
  options: { branch?: string; headers?: Record<string, string> } = {}
): Promise<Response> {
  const request = new Request(`http://localhost${reportPath(deploymentId)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...(options.branch ? { "x-trigger-branch": options.branch } : {}),
      ...options.headers,
    },
    body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body),
    // @ts-expect-error duplex isn't in the lib types yet but Node requires it for a stream body
    duplex: "half",
  });
  return callAction(request, deploymentId);
}

async function serveRoute(deploymentId: string) {
  const server = http.createServer(async (req, res) => {
    const request = new Request(`http://localhost${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: createReadableStreamFromReadable(req),
      // @ts-expect-error duplex isn't in the lib types yet but Node requires it for a stream body
      duplex: "half",
    });
    const response = await callAction(request, deploymentId);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, close: () => new Promise((resolve) => server.close(resolve)) };
}

function connect(port: number) {
  const socket = net.connect(port, "127.0.0.1");
  let received = "";
  let closed = false;
  socket.on("data", (data) => (received += data.toString()));
  socket.on("error", () => {});
  socket.on("close", () => (closed = true));
  return {
    socket,
    statuses: () => [...received.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((m) => m[1]),
    closed: () => closed,
  };
}

function rawReport(deploymentId: string, apiKey: string, framing: string, body: Buffer | string) {
  const head = `POST ${reportPath(deploymentId)} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${apiKey}\r\n`;
  if (framing === "chunked") {
    return Buffer.concat([
      Buffer.from(`${head}Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n`),
      Buffer.from(body),
      Buffer.from("\r\n0\r\n\r\n"),
    ]);
  }
  return Buffer.concat([
    Buffer.from(`${head}Content-Length: ${body.length}\r\n\r\n`),
    Buffer.from(body),
  ]);
}

describe("POST /api/v1/deployments/:deploymentId/build-env-var-report", () => {
  it("needs write:deployments and a deployment of the key's environment", async () => {
    const { environment, deployment, set, keyWith, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "RUNS_ONLY", "a", RUNS_ONLY);
    const staging = await environment("STAGING", "staging");
    const prodDeployment = await deployment(prod.id);
    const stagingDeployment = await deployment(staging.id);

    const deploys = await keyWith(prod.id, ["read:deployments", "write:deployments"]);
    for (const key of [prod.apiKey, deploys]) {
      const response = await report(prodDeployment.friendlyId, key, { synced: [] });
      expect(response.status).toBe(200);
    }

    for (const scopes of [["read:deployments"], ["read:buildEnvVars"], ["write:envvars"]]) {
      const key = await keyWith(prod.id, scopes);
      const response = await report(prodDeployment.friendlyId, key, { synced: [] });
      expect(response.status).toBe(403);
    }

    expect((await report(prodDeployment.friendlyId, "tr_prod_unknown", {})).status).toBe(401);

    const otherEnvironment = await report(stagingDeployment.friendlyId, prod.apiKey, {
      synced: ["RUNS_ONLY"],
    });
    expect(otherEnvironment.status).toBe(404);
    expect((await stored(stagingDeployment.id)).syncSkippedEnvVars).toEqual([]);
    expect((await report("deployment_unknown", prod.apiKey, { synced: [] })).status).toBe(404);
  });

  it("keeps only names with a value in the deployment's environment, and never names them in the response", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const staging = await environment("STAGING", "staging");
    await set(prod.id, "RUNS_ONLY", "a", RUNS_ONLY);
    await set(staging.id, "STAGING_RUNS_ONLY", "b", RUNS_ONLY);
    const target = await deployment(prod.id);

    const response = await report(target.friendlyId, prod.apiKey, {
      synced: ["RUNS_ONLY", "NOT_A_VARIABLE", "RUNS_ONLY", "STAGING_RUNS_ONLY"],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });

    expect((await stored(target.id)).syncSkippedEnvVars).toEqual(["RUNS_ONLY"]);
  });

  it("accepts names the API allows beyond letters, digits and underscores", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "MY-VAR.v2", "value", RUNS_ONLY);
    const target = await deployment(prod.id);

    const response = await report(target.friendlyId, prod.apiKey, {
      synced: ["MY-VAR.v2", "ProgramFiles(x86)"],
    });
    expect(response.status).toBe(200);
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual(["MY-VAR.v2"]);
  });

  it("refuses values, and ignores fields it does not know without storing them", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "API_KEY", "real-secret", RUNS_ONLY);
    const target = await deployment(prod.id);

    for (const body of [
      { synced: { API_KEY: "sent-secret" } },
      { synced: ["API_KEY=sent-secret"] },
      { synced: ["API_KEY", "sent-secret value"] },
      { syncedParent: [""] },
      { synced: ["API_KEY\u0000sent-secret"] },
      { synced: ["API_KEY\uD800sent-secret"] },
      { synced: [{ key: "API_KEY", value: "sent-secret" }] },
      ["API_KEY"],
      "API_KEY=sent-secret",
    ]) {
      const response = await report(target.friendlyId, prod.apiKey, body);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("sent-secret");
    }
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([]);

    const extra = await report(target.friendlyId, prod.apiKey, {
      synced: ["API_KEY"],
      variables: { API_KEY: "sent-secret" },
    });
    expect(extra.status).toBe(200);
    expect(await extra.text()).not.toContain("sent-secret");
    const row = await database.prisma.workerDeployment.findFirstOrThrow({
      where: { id: target.id },
    });
    expect(JSON.stringify(row)).not.toContain("sent-secret");
    expect(row.syncSkippedEnvVars).toEqual(["API_KEY"]);
  });

  it("refuses more than 1,000 names in a list, names over 1,024 characters and bodies over 256 KiB", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "RUNS_ONLY", "value", RUNS_ONLY);
    const target = await deployment(prod.id);
    const names = (count: number) => Array.from({ length: count }, (_, i) => `NAME_${i}`);

    for (const list of ["synced", "syncedParent"]) {
      const response = await report(target.friendlyId, prod.apiKey, { [list]: names(1_001) });
      expect(response.status).toBe(400);
    }
    const longName = await report(target.friendlyId, prod.apiKey, {
      synced: ["RUNS_ONLY", "A".repeat(1_025)],
    });
    expect(longName.status).toBe(400);
    const overCap = await report(target.friendlyId, prod.apiKey, {
      synced: ["RUNS_ONLY", "A".repeat(256 * 1024)],
    });
    expect(overCap.status).toBe(413);
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([]);

    const atLimits = await report(target.friendlyId, prod.apiKey, {
      synced: [...names(998), "A".repeat(1_024), "RUNS_ONLY"],
    });
    expect(atLimits.status).toBe(200);
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual(["RUNS_ONLY"]);
  });

  it("refuses a Content-Length over the cap without waiting for the body", async () => {
    const { environment, deployment } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const target = await deployment(prod.id);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await released;
        controller.close();
      },
    });

    const response = await report(target.friendlyId, prod.apiKey, body, {
      headers: { "content-length": String(256 * 1024 + 1) },
    });
    release();
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: `Request body is over ${256 * 1024} bytes` });
  });

  it.each([
    ["content-length", 300_000],
    ["chunked", 300_000],
    ["chunked", 1_000_000],
  ])(
    "answers an oversized %s body of %i bytes over HTTP with a 413 and keeps the connection usable",
    async (framing, bytes) => {
      const { environment, deployment, stored } = await setup();
      const prod = await environment("PRODUCTION", "prod");
      const target = await deployment(prod.id);
      const server = await serveRoute(target.friendlyId);
      const connection = connect(server.port);
      try {
        const oversized = rawReport(
          target.friendlyId,
          prod.apiKey,
          framing,
          Buffer.alloc(bytes, "x")
        );
        const valid = rawReport(
          target.friendlyId,
          prod.apiKey,
          framing,
          JSON.stringify({ synced: [] })
        );
        connection.socket.write(Buffer.concat([oversized, valid]));
        await expect.poll(connection.statuses, { timeout: 10_000 }).toEqual(["413", "200"]);
      } finally {
        connection.socket.destroy();
        await server.close();
      }
      expect((await stored(target.id)).syncSkippedEnvVars).toEqual([]);
    }
  );

  it("stops reading an oversized body at the ingress body limit", async () => {
    const { environment, deployment } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const target = await deployment(prod.id);
    const server = await serveRoute(target.friendlyId);
    const connection = connect(server.port);
    try {
      const ingressLimitBytes = 1024 * 1024;
      const oversized = Buffer.alloc(3 * ingressLimitBytes, "x");
      connection.socket.write(
        Buffer.concat([
          rawReport(target.friendlyId, prod.apiKey, "chunked", oversized),
          rawReport(target.friendlyId, prod.apiKey, "chunked", JSON.stringify({ synced: [] })),
        ])
      );
      await expect.poll(connection.closed, { timeout: 10_000 }).toBe(true);
      expect(connection.statuses()).not.toContain("200");
    } finally {
      connection.socket.destroy();
      await server.close();
    }
  });

  it("adds a second report for the same deployment to the first", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "FIRST_RUNS_ONLY", "a", RUNS_ONLY);
    await set(prod.id, "SECOND_RUNS_ONLY", "b", RUNS_ONLY);
    const target = await deployment(prod.id);

    await report(target.friendlyId, prod.apiKey, { synced: ["SECOND_RUNS_ONLY"] });
    await report(target.friendlyId, prod.apiKey, {
      synced: ["FIRST_RUNS_ONLY", "SECOND_RUNS_ONLY"],
    });
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([
      "FIRST_RUNS_ONLY",
      "SECOND_RUNS_ONLY",
    ]);
  });

  it("leaves the deployment row alone when a report has nothing to store on it", async () => {
    const { environment, deployment, set } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "BOTH", "a");
    const target = await deployment(prod.id);
    const rowVersion = async () =>
      (
        await database.prisma.$queryRaw<{ xmin: string }[]>`
          SELECT xmin::text FROM "WorkerDeployment" WHERE id = ${target.id}`
      )[0].xmin;
    const before = await rowVersion();

    for (const body of [
      {},
      { synced: [] },
      { synced: ["BOTH", "NOT_A_VARIABLE"] },
      { cliVersion: "4.10.0" },
    ]) {
      expect((await report(target.friendlyId, prod.apiKey, body)).status).toBe(200);
    }
    expect(await rowVersion()).toBe(before);
  });

  it("stores synced names builds cannot read as skipped", async () => {
    const { environment, deployment, set, toVault, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "SYNCED_BOTH", "a");
    await set(prod.id, "SYNCED_RUNS_ONLY", "b", RUNS_ONLY);
    await set(prod.id, "SYNCED_VAULT", "c");
    await toVault(prod.id, "SYNCED_VAULT");
    await set(prod.id, "NOT_SYNCED", "d", RUNS_ONLY);
    const target = await deployment(prod.id);

    await report(target.friendlyId, prod.apiKey, {
      synced: ["SYNCED_BOTH", "SYNCED_RUNS_ONLY", "SYNCED_VAULT", "NEVER_CREATED"],
    });

    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([
      "SYNCED_RUNS_ONLY",
      "SYNCED_VAULT",
    ]);
  });

  it("drops a parent skip when the same sync wrote the name to the branch for builds", async () => {
    const { environment, branchOf, deployment, set, stored } = await setup();
    const preview = await environment("PREVIEW", "preview");
    const branch = await branchOf(preview.id, "feature");
    await set(preview.id, "FOO", "parent", RUNS_ONLY);
    await set(branch.id, "FOO", "branch", { runs: true, builds: true });
    await set(preview.id, "PARENT_RUNS_ONLY", "parent", RUNS_ONLY);
    await set(preview.id, "PARENT_BOTH", "parent");
    await set(branch.id, "BRANCH_RUNS_ONLY", "branch", RUNS_ONLY);
    await set(preview.id, "BRANCH_RUNS_ONLY", "parent", RUNS_ONLY);
    const target = await deployment(branch.id);

    const response = await report(
      target.friendlyId,
      preview.apiKey,
      {
        synced: ["FOO", "BRANCH_RUNS_ONLY"],
        syncedParent: ["FOO", "PARENT_RUNS_ONLY", "PARENT_BOTH", "BRANCH_RUNS_ONLY"],
      },
      { branch: "feature" }
    );
    expect(response.status).toBe(200);

    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([
      "BRANCH_RUNS_ONLY",
      "PARENT_RUNS_ONLY",
    ]);
  });

  it("lists a branch's inherited value builds cannot read as skipped by the branch's sync", async () => {
    const { environment, branchOf, deployment, set, stored } = await setup();
    const preview = await environment("PREVIEW", "preview");
    const branch = await branchOf(preview.id, "feature");
    await set(preview.id, "INHERITED_RUNS_ONLY", "parent", RUNS_ONLY);
    await set(preview.id, "INHERITED_BOTH", "parent");
    const target = await deployment(branch.id);

    const response = await report(
      target.friendlyId,
      preview.apiKey,
      {
        synced: ["INHERITED_RUNS_ONLY", "INHERITED_BOTH"],
        syncedParent: ["INHERITED_RUNS_ONLY", "INHERITED_BOTH"],
      },
      { branch: "feature" }
    );
    expect(response.status).toBe(200);

    expect((await stored(target.id)).syncSkippedEnvVars).toEqual(["INHERITED_RUNS_ONLY"]);
  });

  it("keeps the names of two concurrent reports for the same deployment", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "BUNDLE_VAR", "a", RUNS_ONLY);
    await set(prod.id, "INDEX_VAR", "b", RUNS_ONLY);
    const target = await deployment(prod.id);

    const responses = await Promise.all([
      report(target.friendlyId, prod.apiKey, { synced: ["BUNDLE_VAR"] }),
      report(target.friendlyId, prod.apiKey, { synced: ["INDEX_VAR"] }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual(["BUNDLE_VAR", "INDEX_VAR"]);
  });

  it("ignores parent sync names outside a preview branch", async () => {
    const { environment, deployment, set, stored } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "SYNCED", "a", RUNS_ONLY);
    const target = await deployment(prod.id);

    await report(target.friendlyId, prod.apiKey, { syncedParent: ["SYNCED"] });
    expect((await stored(target.id)).syncSkippedEnvVars).toEqual([]);
  });
});
