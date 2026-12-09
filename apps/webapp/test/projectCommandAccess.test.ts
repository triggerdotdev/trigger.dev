import { postgresTest } from "@internal/testcontainers";
import { generateJWT } from "@trigger.dev/core/v3/jwt";
import type { PrismaClient, RuntimeEnvironment } from "@trigger.dev/database";
import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, vi } from "vitest";
import type * as RetrieveRunRoute from "~/routes/api.v3.runs.$runId";
import type * as ListRunsRoute from "~/routes/api.v1.runs";
import type * as PromoteRoute from "~/routes/api.v1.deployments.$deploymentVersion.promote";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import { seedTestRun } from "./helpers/seedTestRun";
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
  };
});

let retrieve: typeof RetrieveRunRoute.loader;
let list: typeof ListRunsRoute.loader;
let promote: typeof PromoteRoute.action;

beforeAll(async () => {
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");
  vi.stubEnv("SCHEDULE_WORKER_ENABLED", "0");
  ({ loader: retrieve } = await import("~/routes/api.v3.runs.$runId"));
  ({ loader: list } = await import("~/routes/api.v1.runs"));
  ({ action: promote } = await import("~/routes/api.v1.deployments.$deploymentVersion.promote"));
});

vi.setConfig({ testTimeout: 60_000 });

function headers(token: string, projectRef: string, env: string, branch?: string) {
  return {
    Authorization: `Bearer ${token}`,
    "x-trigger-project-ref": projectRef,
    "x-trigger-environment": env,
    ...(branch === undefined ? {} : { "x-trigger-branch": branch }),
  };
}

function getRun(runId: string, headers: HeadersInit) {
  return retrieve({
    request: new Request(`https://api.example.com/api/v3/runs/${runId}`, { headers }),
    params: { runId },
    context: {},
  });
}

function createDevBranch(
  prisma: PrismaClient,
  root: RuntimeEnvironment,
  branchName: string,
  archivedAt?: Date
) {
  const id = randomBytes(10).toString("hex");
  return prisma.runtimeEnvironment.create({
    data: {
      slug: `dev-${branchName}`,
      apiKey: `tr_dev_${id}`,
      pkApiKey: `pk_dev_${id}`,
      shortcode: id,
      type: "DEVELOPMENT",
      parentEnvironmentId: root.id,
      branchName,
      archivedAt,
      orgMemberId: root.orgMemberId,
      projectId: root.projectId,
      organizationId: root.organizationId,
    },
  });
}

describe("Environment-targeted project commands", () => {
  postgresTest(
    "a PAT can read its own dev run, but not other branches or projects",
    async ({ prisma }) => {
      db.client = prisma;
      const { pat, project, environment, organization } = await seedTestUserProject(prisma);
      const other = await seedTestUserProject(prisma);
      const otherMember = await prisma.orgMember.create({
        data: { userId: other.user.id, organizationId: organization.id, role: "MEMBER" },
      });
      const otherDev = await prisma.runtimeEnvironment.create({
        data: {
          slug: "dev",
          type: "DEVELOPMENT",
          apiKey: "tr_dev_other_user",
          pkApiKey: "pk_dev_other_user",
          shortcode: "other-user",
          projectId: project.id,
          organizationId: organization.id,
          orgMemberId: otherMember.id,
        },
      });
      const active = await createDevBranch(prisma, environment, "active");
      const archived = await createDevBranch(prisma, environment, "archived", new Date());
      const otherBranch = await createDevBranch(prisma, otherDev, "other-user");
      const [run, archivedRun, otherBranchRun, otherProjectRun] = await Promise.all(
        [active, archived, otherBranch, other.environment].map((env) =>
          seedTestRun(prisma, { projectId: env.projectId, environmentId: env.id })
        )
      );
      const { runFriendlyId } = run;

      const asPat = (branch?: string) => headers(pat.token, project.externalRef, "dev", branch);
      const response = await getRun(runFriendlyId, asPat("refs/heads/active"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: runFriendlyId });
      expect((await getRun(runFriendlyId, asPat())).status).toBe(404);
      expect((await getRun(archivedRun.runFriendlyId, asPat("archived"))).status).toBe(404);
      expect((await getRun(otherBranchRun.runFriendlyId, asPat("other-user"))).status).toBe(404);
      expect(
        (
          await getRun(
            otherProjectRun.runFriendlyId,
            headers(pat.token, other.project.externalRef, "dev")
          )
        ).status
      ).toBe(404);
      expect(
        (await getRun(runFriendlyId, headers(pat.token, project.externalRef, "prod", "active")))
          .status
      ).toBe(400);

      await prisma.personalAccessToken.update({
        where: { id: pat.id },
        data: { revokedAt: new Date() },
      });
      const revoked = await getRun(runFriendlyId, asPat("active"));
      const missingProject = await getRun(runFriendlyId, headers(pat.token, "proj_missing", "dev"));
      expect(revoked.status).toBe(401);
      expect(missingProject.status).toBe(revoked.status);
      expect(await missingProject.json()).toEqual(await revoked.json());
    }
  );

  postgresTest(
    "binds OAT commands to the owning organization without broadening a legacy JWT",
    async ({ prisma }) => {
      db.client = prisma;
      const { project, environment, organization } = await seedTestEnvironment(prisma, {
        type: "PRODUCTION",
      });
      const other = await seedTestEnvironment(prisma, { type: "PRODUCTION" });
      const otherRun = await seedTestRun(prisma, {
        projectId: other.project.id,
        environmentId: other.environment.id,
      });
      const { runFriendlyId } = await seedTestRun(prisma, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const token = `tr_oat_${randomBytes(20).toString("hex")}`;
      const { hashToken } = await import("~/utils/tokens.server");
      const oat = await prisma.organizationAccessToken.create({
        data: { name: "cli", organizationId: organization.id, hashedToken: hashToken(token) },
      });

      const asOat = headers(token, project.externalRef, "prod");
      expect((await getRun(runFriendlyId, asOat)).status).toBe(200);
      expect(
        (await getRun(otherRun.runFriendlyId, headers(token, other.project.externalRef, "prod")))
          .status
      ).toBe(404);
      expect((await getRun(runFriendlyId, headers(token, project.externalRef, "dev"))).status).toBe(
        403
      );

      const readOne = await generateJWT({
        secretKey: environment.apiKey,
        payload: { pub: true, sub: environment.id, scopes: [`read:runs:${runFriendlyId}`] },
        expirationTime: "15m",
      });
      const auth = { Authorization: `Bearer ${readOne}` };
      expect((await getRun(runFriendlyId, auth)).status).toBe(200);
      expect(
        (
          await list({
            request: new Request("https://api.example.com/api/v1/runs", { headers: auth }),
            params: {},
            context: {},
          })
        ).status
      ).toBe(403);
      const version = "20260101.1";
      const worker = await prisma.backgroundWorker.create({
        data: {
          projectId: project.id,
          runtimeEnvironmentId: environment.id,
          contentHash: "worker",
          friendlyId: "worker_test",
          metadata: { packageVersion: "4.9.0", contentHash: "worker", tasks: [] },
          version,
        },
      });
      const deployment = await prisma.workerDeployment.create({
        data: {
          projectId: project.id,
          environmentId: environment.id,
          contentHash: "deployment",
          friendlyId: "deployment_test",
          shortCode: "test",
          templateKey: "template",
          status: "DEPLOYED",
          version,
          workerId: worker.id,
        },
      });
      const path = `/api/v1/deployments/${version}/promote`;
      const { runWithHttpContext } = await import("~/services/httpAsyncStorage.server");
      const { getRequestActor } = await import("~/services/auditLogs/auditContext.server");
      await runWithHttpContext(
        {
          requestId: "req_test",
          path,
          host: "api.example.com",
          method: "POST",
          abortController: new AbortController(),
        },
        async () => {
          const response = await promote({
            request: new Request(`https://api.example.com${path}?allowRollbacks=true`, {
              method: "POST",
              headers: asOat,
            }),
            params: { deploymentVersion: version },
            context: {},
          });
          expect(response.status).toBe(200);
          expect(getRequestActor()).toEqual({ type: "oat", id: oat.id });
        }
      );
      expect(
        await prisma.workerDeploymentPromotion.findFirst({
          where: { environmentId: environment.id },
        })
      ).toMatchObject({ deploymentId: deployment.id });
    }
  );
});
