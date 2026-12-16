import type { PrismaClient } from "@trigger.dev/database";
import { containerTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import type * as DbServer from "~/db.server";
import { adminGetUsers } from "~/models/admin.server";

// The admin users list reads the test's database.
const holder = vi.hoisted(() => ({
  prisma: undefined as unknown as Record<string | symbol, unknown>,
}));
vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServer>();
  const prisma = new Proxy({}, { get: (_target, prop) => holder.prisma[prop] });
  return { ...actual, prisma, $replica: prisma };
});

vi.setConfig({ testTimeout: 30_000 });

function suffix() {
  return Math.random().toString(36).slice(2, 10);
}

describe("admin user search within a directory", () => {
  // Catches: a hidden org's name or slug finding a user through the visible orgs.
  containerTest(
    "matches org titles and slugs only among the directory's orgs",
    async ({ prisma }: { prisma: PrismaClient }) => {
      holder.prisma = prisma as unknown as Record<string | symbol, unknown>;
      const user = await prisma.user.create({
        data: { email: `member-${suffix()}@test.local`, authenticationMethod: "MAGIC_LINK" },
      });
      const visible = await prisma.organization.create({
        data: {
          title: "Visible",
          slug: `visible-${suffix()}`,
          members: { create: [{ userId: user.id }] },
        },
      });
      const hiddenSlug = `hidden-${suffix()}`;
      await prisma.organization.create({
        data: {
          title: "Secret Hidden Co",
          slug: hiddenSlug,
          members: { create: [{ userId: user.id }] },
        },
      });

      const search = async (term: string) =>
        (await adminGetUsers([visible.id], { page: 1, search: term })).users.map((u) => u.id);

      expect(await search("Visible")).toEqual([user.id]);
      expect(await search("Secret Hidden")).toEqual([]);
      expect(await search(hiddenSlug)).toEqual([]);
      expect(
        (await adminGetUsers("all", { page: 1, search: "Secret Hidden" })).users.map((u) => u.id)
      ).toEqual([user.id]);
    }
  );
});
