import { Prisma, $transaction as realTransaction } from "@trigger.dev/database";
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardAction: (_options: unknown, handler: object) => handler,
  dashboardLoader: (_options: unknown, handler: object) => handler,
}));

vi.mock("~/db.server", () => ({
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
  get sqlDatabaseSchema() {
    return Prisma.sql([`public`]);
  },
  $transaction: (client: PrismaClient, nameOrFn: unknown, fnOrOptions?: unknown) => {
    const fn = (typeof nameOrFn === "function" ? nameOrFn : fnOrOptions) as Parameters<
      typeof realTransaction
    >[1];
    return realTransaction(client, fn, () => {});
  },
}));

import { action } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.settings.integrations/route";
import { BuildSettingsSchema } from "~/v3/buildSettings";
import { createTestOrgProjectWithMember } from "./fixtures/environmentVariablesFixtures";

type Handler = (args: {
  request: Request;
  params: Record<string, string>;
  user: { id: string; admin: boolean; isImpersonating: boolean };
}) => Promise<Response>;

describe("saving build settings", () => {
  // Catches: a save writing the retired native build opt-out, as a staff save without the hidden switch did.
  postgresTest.for([
    ["an admin", { admin: true, isImpersonating: false }],
    ["an admin impersonating", { admin: true, isImpersonating: true }],
    ["a member", { admin: false, isImpersonating: false }],
  ])(
    "by %s writes only the submitted fields and drops a stored opt-out",
    async ([, flags], { prisma }) => {
      db.client = prisma;
      const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
      const stored = { installCommand: "npm ci", disableNativeBuildServer: true };
      await prisma.project.update({ where: { id: project.id }, data: { buildSettings: stored } });
      expect(BuildSettingsSchema.safeParse(stored)).toEqual({
        success: true,
        data: { installCommand: "npm ci" },
      });

      const body = new FormData();
      body.set("action", "update-build-settings");
      body.set("installCommand", "pnpm install");
      body.set("triggerConfigFilePath", "");
      body.set("preBuildCommand", "");
      const path = `/orgs/${organization.slug}/projects/${project.slug}/env/prod/settings/integrations`;

      const response = await (action as unknown as Handler)({
        request: new Request(`http://localhost:3030${path}`, { method: "POST", body }),
        params: {
          organizationSlug: organization.slug,
          projectParam: project.slug,
          envParam: "prod",
        },
        user: { id: user.id, ...flags },
      });

      expect(response.status).toBe(302);
      const saved = await prisma.project.findFirstOrThrow({
        where: { id: project.id },
        select: { buildSettings: true },
      });
      expect(saved.buildSettings).toEqual({ installCommand: "pnpm install" });
    }
  );
});
