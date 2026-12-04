import { markReadReplicaClient, RoutingRunStore, type RunStore } from "@internal/run-store";
import { postgresTest } from "@internal/testcontainers";
import plugin, { signUserActorToken } from "@trigger.dev/rbac";
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { createHash } from "node:crypto";
import { describe, expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";
import * as webappRouteMocks from "./helpers/webappRouteMocks";
import type * as RunStoreModule from "~/v3/runStore.server";

vi.setConfig({ testTimeout: 60_000 });

const SECRET = "test-session-secret-for-run-project-route";

const ctx = vi.hoisted(() => ({
  prisma: undefined as unknown as PrismaClient,
  rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
  store: undefined as unknown,
}));

vi.mock("~/db.server", () => webappRouteMocks.dbServerProxyMock(ctx));
vi.mock("~/env.server", () => ({
  env: { SESSION_SECRET: "test-session-secret-for-run-project-route" },
}));
vi.mock("~/services/logger.server", () => webappRouteMocks.loggerMock());
vi.mock("~/services/personalAccessToken.server", () => webappRouteMocks.personalAccessTokenMock());
vi.mock("~/services/authTelemetry.server", () => webappRouteMocks.authTelemetryMock());
vi.mock("~/services/tenantContext.server", () => webappRouteMocks.tenantContextMock());
vi.mock("~/v3/services/worker/workerGroupTokenService.server", () =>
  webappRouteMocks.workerGroupTokenServiceMock()
);
vi.mock("~/v3/services/common.server", () => webappRouteMocks.serviceValidationErrorMock());
vi.mock("@internal/run-engine", () => webappRouteMocks.engineServiceValidationErrorMock());
vi.mock("~/services/rbac.server", () => ({
  rbac: new Proxy({}, { get: (_, prop: string) => ctx.rbac[prop] }),
}));
vi.mock("~/v3/runStore.server", async (importOriginal) => {
  const actual = await importOriginal<typeof RunStoreModule>();
  return {
    ...actual,
    runStore: new Proxy(
      {},
      {
        get(_, prop) {
          const store = (ctx.store ?? actual.runStore) as Record<string | symbol, unknown>;
          const value = store[prop];
          return typeof value === "function" ? value.bind(store) : value;
        },
      }
    ),
  };
});

import { loader } from "~/routes/api.v1.runs.$runId.project";

// The real fallback, except that inside an organization the user's role withholds `type`.
function roleWithholds(type: string) {
  const real = ctx.rbac;
  const withholding = (ability: Record<string, any>) =>
    new Proxy(ability, {
      get(target, prop) {
        if (prop !== "can") return Reflect.get(target, prop);
        return (action: string, resource: { type: string } | Array<{ type: string }>) =>
          [resource].flat().every((r) => r.type !== type) && target.can(action, resource);
      },
    });
  ctx.rbac = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== "authenticatePat") return value;
      return async (request: Request, scope: { organizationId?: string }) => {
        const result = await value.call(target, request, scope);
        return result.ok && scope.organizationId
          ? { ...result, ability: withholding(result.ability) }
          : result;
      };
    },
  });
  return () => {
    ctx.rbac = real;
  };
}

function unroutableStore() {
  const unreachable = new Proxy(
    {},
    {
      get() {
        throw new Error("no sub-store should be reached for an unconfigured shard key");
      },
    }
  ) as RunStore;
  ctx.store = new RoutingRunStore({ new: unreachable, legacy: unreachable });
  return () => {
    ctx.store = undefined;
  };
}

function use(prisma: PrismaClient) {
  ctx.prisma = prisma;
  markReadReplicaClient(prisma);
  ctx.rbac = plugin.create(
    { primary: prisma, replica: prisma },
    { forceFallback: true, userActorSecret: SECRET }
  ) as any;
}

async function patFor(prisma: PrismaClient, userId: string) {
  const pat = `tr_pat_${uniqueId("tok").replace(/\W/g, "")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      name: "cli",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId,
    },
  });
  return { pat, tokenId: token.id };
}

type RunEnvironment = {
  id: string;
  type: RuntimeEnvironmentType;
  projectId: string;
  organizationId: string;
};

async function createRun(prisma: PrismaClient, environment: RunEnvironment) {
  const run = await prisma.taskRun.create({
    data: {
      friendlyId: `run_${uniqueId("r").replace(/\W/g, "")}`,
      taskIdentifier: "my-task",
      payload: "{}",
      payloadType: "application/json",
      traceId: uniqueId("trace"),
      spanId: uniqueId("span"),
      queue: "task/my-task",
      runtimeEnvironmentId: environment.id,
      environmentType: environment.type,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
      status: "EXECUTING",
    },
  });
  return run.friendlyId;
}

async function call(runId: string, token: string) {
  const response = await loader({
    request: new Request(`https://api.trigger.dev/api/v1/runs/${runId}/project`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    params: { runId },
    context: {},
  } as any);
  return { status: response.status, text: await response.text() };
}

async function world(prisma: PrismaClient) {
  use(prisma);
  const a = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: a.project.id }, data: { version: "V3" } });
  const environment = (type: RuntimeEnvironmentType, slug: string, orgMemberId?: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: a.project.id,
      organizationId: a.organization.id,
      type,
      slug,
      orgMemberId,
    });
  const { pat } = await patFor(prisma, a.user.id);
  return { a, environment, pat };
}

describe("GET /api/v1/runs/:runId/project", () => {
  postgresTest(
    "answers with only the project and environment of the caller's run",
    async ({ prisma }) => {
      const { a, environment, pat } = await world(prisma);
      const staging = await environment("STAGING", "stg");
      const runId = await createRun(prisma, staging);

      const response = await call(runId, pat);
      const body = JSON.parse(response.text);

      expect({ status: response.status, keys: Object.keys(body).sort(), body }).toEqual({
        status: 200,
        keys: ["environment", "projectRef"],
        body: { projectRef: a.project.externalRef, environment: "staging" },
      });
    }
  );

  postgresTest("names the branch of a preview-branch run", async ({ prisma }) => {
    const { a, environment, pat } = await world(prisma);
    const parent = await environment("PREVIEW", "preview");
    const branch = await prisma.runtimeEnvironment.create({
      data: {
        slug: uniqueId("preview"),
        type: "PREVIEW",
        projectId: a.project.id,
        organizationId: a.organization.id,
        parentEnvironmentId: parent.id,
        branchName: "feat-x",
        apiKey: uniqueId("api"),
        pkApiKey: uniqueId("pk"),
        shortcode: uniqueId("sc"),
      },
    });
    const runId = await createRun(prisma, branch);

    const response = await call(runId, pat);

    expect({ status: response.status, body: JSON.parse(response.text) }).toEqual({
      status: 200,
      body: { projectRef: a.project.externalRef, environment: "preview", branch: "feat-x" },
    });
  });

  postgresTest(
    "answers every run it will not locate with the same 404 bytes",
    async ({ prisma }) => {
      const { a, environment, pat } = await world(prisma);
      await environment("DEVELOPMENT", "dev", a.orgMember.id);

      const colleague = await createTestUser(prisma);
      const member = await prisma.orgMember.create({
        data: { organizationId: a.organization.id, userId: colleague.id, role: "MEMBER" },
      });
      const theirs = await environment("DEVELOPMENT", uniqueId("dev"), member.id);
      const inTheirDev = await createRun(prisma, theirs);
      const sibling = await prisma.project.create({
        data: {
          name: "sibling",
          slug: uniqueId("proj"),
          organizationId: a.organization.id,
          externalRef: uniqueId("ext"),
          version: "V3",
        },
      });
      const inTheirOnlyDev = await createRun(
        prisma,
        await createRuntimeEnvironment(prisma, {
          projectId: sibling.id,
          organizationId: a.organization.id,
          type: "DEVELOPMENT",
          slug: "dev",
          orgMemberId: member.id,
        })
      );

      const b = await createTestOrgProjectWithMember(prisma);
      await prisma.project.update({ where: { id: b.project.id }, data: { version: "V3" } });
      const foreign = await createRuntimeEnvironment(prisma, {
        projectId: b.project.id,
        organizationId: b.organization.id,
        type: "PRODUCTION",
        slug: "prod",
      });
      const inOtherOrg = await createRun(prisma, foreign);

      const visible = await createRun(prisma, await environment("PRODUCTION", "prod"));
      const { tokenId } = await patFor(prisma, a.user.id);
      const uat = await signUserActorToken(SECRET, {
        userId: a.user.id,
        client: "cli",
        pat: tokenId,
      });

      const during = async (setUp: () => () => void, runId: string) => {
        const restore = setUp();
        try {
          return await call(runId, pat);
        } finally {
          restore();
        }
      };

      const answers = {
        notFound: await call("run_doesnotexist000000000", pat),
        otherOrganization: await call(inOtherOrg, pat),
        otherMembersDev: await call(inTheirDev, pat),
        noDevOfTheirOwn: await call(inTheirOnlyDev, pat),
        malformed: await call("not a run id", pat),
        unroutable: await during(unroutableStore, `run_${"c".repeat(24)}z2`),
        userActorToken: await call(visible, uat),
        apiKeysWithheld: await during(() => roleWithholds("apiKeys"), visible),
        runsWithheld: await during(() => roleWithholds("runs"), visible),
      };

      expect((await call(visible, pat)).status).toBe(200);
      expect(answers).toEqual(
        Object.fromEntries(
          Object.keys(answers).map((key) => [
            key,
            { status: 404, text: JSON.stringify({ error: "Run not found" }) },
          ])
        )
      );
    }
  );
});
