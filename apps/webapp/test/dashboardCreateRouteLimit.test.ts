import { describe, expect, vi } from "vitest";
import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { seedTestEnvironment } from "./helpers/seedTestEnvironment";
import type * as MetricDashboardModule from "~/v3/services/metricDashboard.server";

const state = vi.hoisted(() => ({
  prisma: undefined as unknown,
  userId: "",
  project: undefined as unknown,
}));

vi.mock("~/services/session.server", () => ({
  requireUserId: async () => state.userId,
}));
vi.mock("~/models/project.server", () => ({
  findProjectBySlug: async () => state.project,
}));
vi.mock("~/v3/services/metricDashboard.server", async (importActual) => {
  const actual = await importActual<typeof MetricDashboardModule>();
  // The real service against the test database, with a one-dashboard plan.
  class TestMetricDashboardService extends actual.MetricDashboardService {
    constructor() {
      super(state.prisma as PrismaClient, async () => ({ dashboards: 1, widgetsPerDashboard: 16 }));
    }
  }
  return { ...actual, MetricDashboardService: TestMetricDashboardService };
});

import { action } from "~/routes/resources.orgs.$organizationSlug.projects.$projectParam.env.$envParam.dashboards.create";

vi.setConfig({ testTimeout: 60_000 });

function submit(title: string) {
  const body = new FormData();
  body.set("title", title);
  return action({
    request: new Request("https://app.trigger.dev/resources/dashboards/create", {
      method: "POST",
      body,
    }),
    params: { organizationSlug: "org", projectParam: "proj", envParam: "dev" },
    context: {},
  } as any);
}

describe("dashboard create action", () => {
  postgresTest(
    "tells the losing tab the limit was reached instead of failing with a 403",
    async ({ prisma }) => {
      const { organization, project } = await seedTestEnvironment(prisma);
      state.prisma = prisma;
      state.project = project;
      const user = await prisma.user.create({
        data: { email: "limit@example.com", authenticationMethod: "MAGIC_LINK" },
      });
      state.userId = user.id;

      // Two tabs that both loaded the page one dashboard below the limit.
      const results = await Promise.allSettled([submit("First"), submit("Second")]);

      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const responses = results.map((r) => (r as PromiseFulfilledResult<Response>).value);

      const created = responses.filter((r) => r.status === 302);
      const refused = responses.filter((r) => r.status !== 302);
      expect(created).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(await refused[0].json()).toEqual({ limitReached: true });
      expect(
        await prisma.metricsDashboard.count({ where: { organizationId: organization.id } })
      ).toBe(1);
    }
  );
});
