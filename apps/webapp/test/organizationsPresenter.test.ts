import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", async () => {
  const { Prisma, boundedIn } = await import("@trigger.dev/database");
  const client = () => db.client;
  return {
    Prisma,
    boundedIn,
    sqlDatabaseSchema: Prisma.sql([`public`]),
    runOpsSplitReadEnabled: false,
    runOpsShardHandles: [],
    get prisma() {
      return client();
    },
    get $replica() {
      return client();
    },
    get webhookPrisma() {
      return client();
    },
    get webhookReplica() {
      return client();
    },
    get webhookPartitionPrisma() {
      return client();
    },
    $transaction: (prisma: PrismaClient, nameOrFn: unknown, fnOrOptions?: unknown) =>
      prisma.$transaction(
        (typeof nameOrFn === "function" ? nameOrFn : fnOrOptions) as Parameters<
          PrismaClient["$transaction"]
        >[0]
      ),
  };
});

describe("OrganizationsPresenter", () => {
  containerTest(
    "reports remote MCP by the same rule the MCP server applies",
    async ({ prisma, redisOptions }) => {
      db.client = prisma;
      const { pointAllRedisAt } = await import("./helpers/redisEnv");
      pointAllRedisAt(redisOptions.host!, redisOptions.port!);
      const { OrganizationsPresenter } = await import("~/presenters/OrganizationsPresenter.server");

      const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
      await prisma.organization.update({
        where: { id: organization.id },
        data: { featureFlags: { hasRemoteMcp: true, computeOnly: "yes" } },
      });
      await prisma.project.update({ where: { id: project.id }, data: { version: "V3" } });
      await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PRODUCTION",
      });

      const result = await new OrganizationsPresenter(prisma).call({
        user: {
          ...user,
          isImpersonating: false,
          dashboardPreferences: { version: "1", projects: {} },
        } as never,
        organizationSlug: organization.slug,
        projectSlug: project.slug,
        environmentSlug: undefined,
        request: new Request(`http://localhost:3030/orgs/${organization.slug}`),
      });

      expect(result.organization.featureFlags.hasRemoteMcp).toBe(true);
    }
  );
});
