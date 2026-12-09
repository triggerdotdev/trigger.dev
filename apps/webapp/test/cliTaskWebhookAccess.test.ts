import { postgresTest } from "@internal/testcontainers";
import { WebhookEndpointId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { buildJwtAbility } from "@trigger.dev/rbac";
import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, vi } from "vitest";
import type * as ApiRateLimit from "~/services/apiRateLimit.server";
import type * as TriggerRoute from "~/routes/api.v1.tasks.$taskId.trigger";
import type * as RetrieveEndpointRoute from "~/routes/api.v1.webhooks.endpoints.$endpointId";
import type * as SetSecretRoute from "~/routes/api.v1.webhooks.endpoints.$endpointId.secret";
import type * as RotateSecretRoute from "~/routes/api.v1.webhooks.endpoints.$endpointId.rotate-secret";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { seedTestUserProject } from "./helpers/seedTestUserProject";

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));
vi.mock("~/db.server", async (importOriginal) => {
  const client = new Proxy({} as PrismaClient, {
    get(_, key: keyof PrismaClient) {
      const value = db.client[key];
      return typeof value === "function" ? value.bind(db.client) : value;
    },
  });
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    prisma: client,
    $replica: client,
    webhookPrisma: client,
    webhookReplica: client,
  };
});

// The run engine is stubbed for webapp tests; record what the route asks for instead.
const triggered = vi.hoisted(() => [] as { taskId: string; environmentId: string; options: any }[]);
vi.mock("~/v3/services/triggerTask.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TriggerTaskService: class {
    async call(taskId: string, environment: { id: string }, _body: unknown, options: unknown) {
      triggered.push({ taskId, environmentId: environment.id, options });
      return { run: { id: "run_internal", friendlyId: "run_cli" }, isCached: false };
    }
  },
}));

// A PAT capped to these scopes. Unset: the controller's own ability.
const patScopes = vi.hoisted(() => ({ value: undefined as string[] | undefined }));

let trigger: typeof TriggerRoute.action;
let retrieve: typeof RetrieveEndpointRoute.loader;
let setSecret: typeof SetSecretRoute.action;
let rotate: typeof RotateSecretRoute.action;
let rateLimitOverride: typeof ApiRateLimit.resolveApiRateLimitOverride;

beforeAll(async () => {
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");
  vi.stubEnv("SCHEDULE_WORKER_ENABLED", "0");
  vi.stubEnv("ENCRYPTION_KEY", "test-encryption-key-for-e2e!!!!!");
  const { rbac } = await import("~/services/rbac.server");
  const authenticatePat = rbac.authenticatePat.bind(rbac);
  vi.spyOn(rbac, "authenticatePat").mockImplementation(async (...args) => {
    const result = await authenticatePat(...args);
    return result.ok && patScopes.value
      ? { ...result, ability: buildJwtAbility(patScopes.value) }
      : result;
  });
  ({ action: trigger } = await import("~/routes/api.v1.tasks.$taskId.trigger"));
  ({ loader: retrieve } = await import("~/routes/api.v1.webhooks.endpoints.$endpointId"));
  ({ action: setSecret } = await import("~/routes/api.v1.webhooks.endpoints.$endpointId.secret"));
  ({ action: rotate } =
    await import("~/routes/api.v1.webhooks.endpoints.$endpointId.rotate-secret"));
  ({ resolveApiRateLimitOverride: rateLimitOverride } =
    await import("~/services/apiRateLimit.server"));
});

vi.setConfig({ testTimeout: 60_000 });

function headers(token: string, projectRef: string, env: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "x-trigger-project-ref": projectRef,
    "x-trigger-environment": env,
  };
}

function triggerTask(taskId: string, auth: Record<string, string>, body: object = {}) {
  const json = JSON.stringify({ payload: {}, ...body });
  return trigger({
    request: new Request(`https://api.example.com/api/v1/tasks/${taskId}/trigger`, {
      method: "POST",
      headers: { ...auth, "Content-Length": String(json.length) },
      body: json,
    }),
    params: { taskId },
    context: {},
  });
}

function endpointRequest(
  endpointId: string,
  auth: Record<string, string>,
  action?: "secret" | "rotate-secret"
) {
  const path = `/api/v1/webhooks/endpoints/${endpointId}${action ? `/${action}` : ""}`;
  const args = { params: { endpointId }, context: {} };
  if (action === "secret") {
    return setSecret({
      ...args,
      request: new Request(`https://api.example.com${path}`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ secret: "whsec_from_provider" }),
      }),
    });
  }
  if (action === "rotate-secret") {
    return rotate({
      ...args,
      request: new Request(`https://api.example.com${path}`, {
        method: "POST",
        headers: auth,
        body: "{}",
      }),
    });
  }
  return retrieve({
    ...args,
    request: new Request(`https://api.example.com${path}`, { headers: auth }),
  });
}

function createEndpoint(
  prisma: PrismaClient,
  environment: { id: string; projectId: string; organizationId: string; type: any }
) {
  return prisma.webhookEndpoint.create({
    data: {
      friendlyId: WebhookEndpointId.generate().friendlyId,
      opaqueId: `op_${randomBytes(12).toString("hex")}`,
      organizationId: environment.organizationId,
      projectId: environment.projectId,
      runtimeEnvironmentId: environment.id,
      environmentType: environment.type,
      source: "stripe",
      declaredId: "payments",
      verifierArtifact: { kind: "config", config: { scheme: "hmac", placement: "header" } },
    },
  });
}

describe("CLI task and webhook commands with a login token", () => {
  postgresTest(
    "a PAT triggers only the tasks it may trigger, in its own environment, without a run token",
    async ({ prisma }) => {
      db.client = prisma;
      triggered.length = 0;
      const { pat, project, environment } = await seedTestUserProject(prisma);
      const other = await seedTestUserProject(prisma);
      const asPat = headers(pat.token, project.externalRef, "dev");

      patScopes.value = undefined;
      const ok = await triggerTask("send-email", asPat);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ id: "run_cli", isCached: false });
      // The CLI reads the run with the PAT itself, so it isn't handed a token for it.
      expect(ok.headers.get("x-trigger-jwt")).toBeNull();
      expect(triggered).toEqual([
        expect.objectContaining({
          taskId: "send-email",
          environmentId: environment.id,
          options: expect.objectContaining({ oneTimeUseToken: undefined }),
        }),
      ]);

      // Another user's project in another org is not found for this PAT.
      expect(
        (await triggerTask("send-email", headers(pat.token, other.project.externalRef, "dev")))
          .status
      ).toBe(404);

      // Stored payload pointers are for credentials that uploaded them.
      const stored = await triggerTask("send-email", asPat, {
        payload: `packets/${environment.id}/run_x/payload.json`,
        options: { payloadType: "application/store" },
      });
      expect(stored.status).toBe(403);

      patScopes.value = ["trigger:tasks:send-email"];
      expect((await triggerTask("send-email", asPat)).status).toBe(200);
      expect((await triggerTask("charge-card", asPat)).status).toBe(403);
      expect(triggered.map(({ taskId }) => taskId)).toEqual(["send-email", "send-email"]);
    }
  );

  postgresTest(
    "webhook secret commands need webhook write, and the grace-period lookup needs webhook read",
    async ({ prisma }) => {
      db.client = prisma;
      const { pat, project, environment } = await seedTestUserProject(prisma);
      const endpoint = await createEndpoint(prisma, environment);
      const other = await seedTestEnvironment(prisma, { type: "PRODUCTION" });
      const otherEndpoint = await createEndpoint(prisma, other.environment);
      const token = `tr_oat_${randomBytes(20).toString("hex")}`;
      const { hashToken } = await import("~/utils/tokens.server");
      await prisma.organizationAccessToken.create({
        data: { name: "cli", organizationId: other.organization.id, hashedToken: hashToken(token) },
      });
      const asPat = headers(pat.token, project.externalRef, "dev");
      const id = endpoint.friendlyId;

      patScopes.value = ["read:runs"];
      expect((await endpointRequest(id, asPat)).status).toBe(403);
      expect((await endpointRequest(id, asPat, "secret")).status).toBe(403);
      expect((await endpointRequest(id, asPat, "rotate-secret")).status).toBe(403);

      patScopes.value = ["read:webhooks"];
      const read = await endpointRequest("payments", asPat);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ id, secretSet: false });
      expect((await endpointRequest(id, asPat, "secret")).status).toBe(403);
      expect((await endpointRequest(id, asPat, "rotate-secret")).status).toBe(403);

      patScopes.value = ["write:webhooks"];
      expect((await endpointRequest(id, asPat, "secret")).status).toBe(200);
      const rotated = await endpointRequest(id, asPat, "rotate-secret");
      expect(rotated.status).toBe(200);
      expect(await rotated.json()).toMatchObject({ id, secret: expect.stringMatching(/^whsec_/) });

      // Another environment's endpoint is not reachable by id.
      patScopes.value = undefined;
      expect((await endpointRequest(otherEndpoint.friendlyId, asPat, "secret")).status).toBe(404);

      // An OAT reaches only its own organization's environments.
      const asOat = headers(token, other.project.externalRef, "prod");
      expect((await endpointRequest(otherEndpoint.friendlyId, asOat)).status).toBe(200);
      expect((await endpointRequest(otherEndpoint.friendlyId, asOat, "secret")).status).toBe(200);
      expect(
        (await endpointRequest(id, headers(token, project.externalRef, "dev"), "secret")).status
      ).toBe(403);
      expect(
        (await endpointRequest(id, headers(token, project.externalRef, "prod"), "secret")).status
      ).toBe(404);
    }
  );

  // Catches: a login token spending its own default budget instead of the environment's, or
  // naming another tenant's project to spend that environment's budget.
  postgresTest(
    "a login token spends the budget of the environment it reaches, at the organization's limit",
    async ({ prisma }) => {
      db.client = prisma;
      patScopes.value = undefined;
      const limit = { type: "tokenBucket", refillRate: 1, interval: "10s", maxTokens: 5 };
      const { pat, project, environment, organization } = await seedTestUserProject(prisma);
      await prisma.organization.update({
        where: { id: organization.id },
        data: { apiRateLimiterConfig: limit },
      });
      const other = await seedTestEnvironment(prisma, { type: "PRODUCTION" });
      await prisma.runtimeEnvironment.create({
        data: {
          slug: "dev-feature",
          type: "DEVELOPMENT",
          apiKey: `tr_dev_${randomBytes(12).toString("hex")}`,
          pkApiKey: `pk_dev_${randomBytes(12).toString("hex")}`,
          shortcode: randomBytes(4).toString("hex"),
          parentEnvironmentId: environment.id,
          branchName: "feature",
          orgMemberId: environment.orgMemberId,
          projectId: project.id,
          organizationId: organization.id,
        },
      });
      const scope = (projectRef: string, env: string, branchName?: string) => ({
        "x-trigger-project-ref": projectRef,
        "x-trigger-environment": env,
        ...(branchName ? { "x-trigger-branch": branchName } : {}),
      });

      expect(
        await rateLimitOverride(`Bearer ${pat.token}`, scope(project.externalRef, "dev"))
      ).toMatchObject({
        config: limit,
        identifier: environment.id,
        tenant: { organizationId: organization.id, environmentId: environment.id },
      });
      // A branch spends its parent environment's budget, as the parent's keys do.
      expect(
        await rateLimitOverride(`Bearer ${pat.token}`, scope(project.externalRef, "dev", "feature"))
      ).toMatchObject({ identifier: environment.id, tenant: { environmentId: environment.id } });
      expect(
        await rateLimitOverride(`Bearer ${pat.token}`, scope(other.project.externalRef, "prod"))
      ).toBeUndefined();
      expect(await rateLimitOverride(`Bearer ${pat.token}`, {})).toBeUndefined();
    }
  );
});
