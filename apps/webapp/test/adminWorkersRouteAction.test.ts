// Drives the real admin workers action against a real Postgres. Only the admin auth wrappers are
// substituted so the handler can be called without a token.
import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", () => ({
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
}));
vi.mock("~/v3/runEngine.server", () => ({ engine: {} }));
vi.mock("~/services/adminApi.server", () => ({
  withAdminApi: (handler: unknown) => handler,
}));
vi.mock("~/services/personalAccessToken.server", () => ({
  requireAdminApiRequest: async () => {},
}));

import { action } from "~/routes/admin.api.v1.workers";

async function post(body: unknown) {
  const request = new Request("https://localhost/admin/api/v1/workers", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
  return (await (action as any)({ request, params: {}, context: {} })) as Response;
}

describe("admin workers action", () => {
  postgresTest("creates a worker group with the given region", async ({ prisma }) => {
    db.client = prisma;

    const response = await post({
      name: "us-test-1-mvm",
      hidden: true,
      workloadType: "MICROVM",
      region: "us-test-1",
    });

    expect(response.status).toBe(200);
    const group = await prisma.workerInstanceGroup.findFirst({
      where: { masterQueue: "us-test-1-mvm" },
    });
    expect(group?.region).toBe("us-test-1");
  });

  postgresTest("leaves region null when it is not given", async ({ prisma }) => {
    db.client = prisma;

    const response = await post({ name: "no-region" });

    expect(response.status).toBe(200);
    const group = await prisma.workerInstanceGroup.findFirst({
      where: { masterQueue: "no-region" },
    });
    expect(group?.region).toBeNull();
  });

  postgresTest("rejects a region the worker queue format can't hold", async ({ prisma }) => {
    db.client = prisma;

    for (const region of ["", "us-test-1 ", "us:test"]) {
      const response = await post({ name: "bad-region", region });
      expect(response.status).toBe(400);
    }
    expect(await prisma.workerInstanceGroup.count()).toBe(0);
  });
});
