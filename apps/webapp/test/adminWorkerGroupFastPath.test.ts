// Drives the real worker group admin route against a real Postgres, authenticating with real
// personal access tokens. Only the RBAC plugin lookup that token creation calls is substituted.
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", async () => {
  const { boundedIn } = await import("@trigger.dev/database");
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  const $transaction = (_client: unknown, nameOrFn: unknown, maybeFn?: unknown) =>
    db.client.$transaction((typeof nameOrFn === "function" ? nameOrFn : maybeFn) as any);
  return { prisma: client, $replica: client, boundedIn, $transaction };
});

vi.mock("~/services/rbac.server", () => ({
  rbac: { isUsingPlugin: async () => false, setTokenRole: async () => ({ ok: true }) },
}));

import { action } from "~/routes/admin.api.v1.workers.$workerGroupId";
import { createPersonalAccessToken } from "~/services/personalAccessToken.server";

async function createTokenForUser(prisma: PrismaClient, { admin }: { admin: boolean }) {
  const suffix = Math.random().toString(36).slice(2, 10);
  const user = await prisma.user.create({
    data: {
      email: `worker-group-admin-${suffix}@example.com`,
      authenticationMethod: "MAGIC_LINK",
      admin,
    },
  });
  const personalAccessToken = (await createPersonalAccessToken({
    name: "worker-group-admin",
    userId: user.id,
  })) as { token: string };
  return personalAccessToken.token;
}

async function seedWorkerGroup(
  prisma: PrismaClient,
  { enableFastPath }: { enableFastPath: boolean }
) {
  db.client = prisma;
  const suffix = Math.random().toString(36).slice(2, 10);
  return prisma.workerInstanceGroup.create({
    data: {
      type: "MANAGED",
      name: `region-${suffix}`,
      masterQueue: `region-${suffix}`,
      description: "Test region",
      hidden: true,
      location: "europe",
      enableFastPath,
      token: { create: { tokenHash: `hash-${suffix}` } },
    },
  });
}

async function callAction(workerGroupId: string, body: unknown, token?: string, method = "POST") {
  try {
    return (await (action as any)({
      request: new Request(`https://test.trigger.dev/admin/api/v1/workers/${workerGroupId}`, {
        method,
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }),
      params: { workerGroupId },
      context: {},
    })) as Response;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

describe("POST /admin/api/v1/workers/:workerGroupId", () => {
  /** Catches: on-call being unable to turn the fast path on for an existing group. */
  postgresTest("turns the fast path on and reports the previous value", async ({ prisma }) => {
    const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: false });
    const token = await createTokenForUser(prisma, { admin: true });

    const response = await callAction(workerGroup.id, { enableFastPath: true }, token);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      workerGroup: {
        id: workerGroup.id,
        name: workerGroup.name,
        masterQueue: workerGroup.masterQueue,
      },
      enableFastPath: { previous: false, current: true },
    });

    const stored = await prisma.workerInstanceGroup.findUniqueOrThrow({
      where: { id: workerGroup.id },
    });
    expect(stored.enableFastPath).toBe(true);
    // Nothing else on the group changes.
    expect({ ...stored, enableFastPath: false, updatedAt: null }).toEqual({
      ...workerGroup,
      updatedAt: null,
    });
  });

  /** Catches: the fast path being impossible to turn off again during an incident. */
  postgresTest("turns the fast path off", async ({ prisma }) => {
    const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: true });
    const token = await createTokenForUser(prisma, { admin: true });

    const response = await callAction(workerGroup.id, { enableFastPath: false }, token);

    expect(response.status).toBe(200);
    expect((await response.json()).enableFastPath).toEqual({ previous: true, current: false });

    const stored = await prisma.workerInstanceGroup.findUniqueOrThrow({
      where: { id: workerGroup.id },
    });
    expect(stored.enableFastPath).toBe(false);
  });

  /** Catches: a typo in the group id silently succeeding or creating something. */
  postgresTest("answers 404 for an unknown worker group", async ({ prisma }) => {
    db.client = prisma;
    const token = await createTokenForUser(prisma, { admin: true });

    const response = await callAction("does-not-exist", { enableFastPath: true }, token);

    expect(response.status).toBe(404);
    expect(await prisma.workerInstanceGroup.count()).toBe(0);
  });

  /** Catches: a body without a boolean flipping the flag to a default. */
  /** Catches: PUT, PATCH or DELETE changing the setting (Remix sends every non-GET to the action). */
  postgresTest(
    "answers 405 for methods other than POST without changing the group",
    async ({ prisma }) => {
      const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: false });
      const token = await createTokenForUser(prisma, { admin: true });

      for (const method of ["PUT", "PATCH", "DELETE"]) {
        const response = await callAction(workerGroup.id, { enableFastPath: true }, token, method);
        expect(response.status, method).toBe(405);
        expect(response.headers.get("Allow"), method).toBe("POST");
      }

      const stored = await prisma.workerInstanceGroup.findUniqueOrThrow({
        where: { id: workerGroup.id },
      });
      expect(stored.enableFastPath).toBe(false);
    }
  );

  postgresTest("answers 400 when enableFastPath is not a boolean", async ({ prisma }) => {
    const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: true });
    const token = await createTokenForUser(prisma, { admin: true });

    const response = await callAction(workerGroup.id, { enableFastPath: "false" }, token);

    expect(response.status).toBe(400);
    const stored = await prisma.workerInstanceGroup.findUniqueOrThrow({
      where: { id: workerGroup.id },
    });
    expect(stored.enableFastPath).toBe(true);
  });

  /** Catches: a group deleted between the read and the update surfacing as a 500. */
  postgresTest("answers 404 when the group is deleted during the change", async ({ prisma }) => {
    const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: false });
    const token = await createTokenForUser(prisma, { admin: true });

    // Real client; the extension deletes the row right after the route reads it, like a
    // concurrent delete would.
    db.client = prisma.$extends({
      query: {
        workerInstanceGroup: {
          async findUnique({ args, query }) {
            const found = await query(args);
            await prisma.workerInstanceGroup.delete({ where: { id: workerGroup.id } });
            return found;
          },
        },
      },
    }) as unknown as PrismaClient;

    const response = await callAction(workerGroup.id, { enableFastPath: true }, token);

    expect(response.status).toBe(404);
    expect(await prisma.workerInstanceGroup.count()).toBe(0);
  });

  /** Catches: a non-admin or unauthenticated caller changing how runs are enqueued. */
  postgresTest(
    "rejects non-admin and missing tokens without changing the group",
    async ({ prisma }) => {
      const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: false });
      const nonAdminToken = await createTokenForUser(prisma, { admin: false });

      expect(
        (await callAction(workerGroup.id, { enableFastPath: true }, nonAdminToken)).status
      ).toBe(403);
      expect((await callAction(workerGroup.id, { enableFastPath: true })).status).toBe(401);

      const stored = await prisma.workerInstanceGroup.findUniqueOrThrow({
        where: { id: workerGroup.id },
      });
      expect(stored.enableFastPath).toBe(false);
    }
  );

  /** Catches: setting one group's rollout dropping or overwriting another group's entry. */
  postgresTest(
    "sets one group's rollout percentage and leaves other groups' entries alone",
    async ({ prisma }) => {
      const first = await seedWorkerGroup(prisma, { enableFastPath: false });
      const second = await seedWorkerGroup(prisma, { enableFastPath: true });
      const token = await createTokenForUser(prisma, { admin: true });

      // Concurrent writes to different groups must both land.
      const [firstResponse, secondResponse] = await Promise.all([
        callAction(first.id, { fastPathRolloutPercentage: 5 }, token),
        callAction(second.id, { fastPathRolloutPercentage: 50 }, token),
      ]);
      expect(firstResponse.status).toBe(200);
      expect((await firstResponse.json()).fastPathRolloutPercentage).toEqual({
        previous: null,
        current: 5,
      });
      expect(secondResponse.status).toBe(200);

      const updated = await callAction(first.id, { fastPathRolloutPercentage: 25 }, token);
      expect((await updated.json()).fastPathRolloutPercentage).toEqual({
        previous: 5,
        current: 25,
      });

      const stored = await prisma.featureFlag.findFirstOrThrow({
        where: { key: "enqueueFastPathRollout" },
      });
      expect(stored.value).toEqual({ [first.masterQueue]: 25, [second.masterQueue]: 50 });

      // The group's own setting is untouched.
      const storedGroup = await prisma.workerInstanceGroup.findUniqueOrThrow({
        where: { id: second.id },
      });
      expect(storedGroup.enableFastPath).toBe(true);
    }
  );

  /** Catches: an operator being unable to hand a group back to its own setting. */
  postgresTest("removes a group's rollout percentage when given null", async ({ prisma }) => {
    const first = await seedWorkerGroup(prisma, { enableFastPath: false });
    const second = await seedWorkerGroup(prisma, { enableFastPath: false });
    const token = await createTokenForUser(prisma, { admin: true });
    await callAction(first.id, { fastPathRolloutPercentage: 10 }, token);
    await callAction(second.id, { fastPathRolloutPercentage: 20 }, token);

    const response = await callAction(first.id, { fastPathRolloutPercentage: null }, token);

    expect((await response.json()).fastPathRolloutPercentage).toEqual({
      previous: 10,
      current: null,
    });
    const stored = await prisma.featureFlag.findFirstOrThrow({
      where: { key: "enqueueFastPathRollout" },
    });
    expect(stored.value).toEqual({ [second.masterQueue]: 20 });
  });

  /** Catches: a malformed percentage reaching the stored map, which would turn off every group. */
  postgresTest(
    "answers 400 for a percentage outside 0-100 or not an integer",
    async ({ prisma }) => {
      const workerGroup = await seedWorkerGroup(prisma, { enableFastPath: false });
      const token = await createTokenForUser(prisma, { admin: true });

      for (const body of [
        { fastPathRolloutPercentage: 101 },
        { fastPathRolloutPercentage: 2.5 },
        {},
      ]) {
        expect((await callAction(workerGroup.id, body, token)).status, JSON.stringify(body)).toBe(
          400
        );
      }
      expect(await prisma.featureFlag.count({ where: { key: "enqueueFastPathRollout" } })).toBe(0);
    }
  );
});
