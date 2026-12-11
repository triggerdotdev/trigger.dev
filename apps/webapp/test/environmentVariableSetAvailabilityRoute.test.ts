import type * as EnvServer from "~/env.server";
import { afterEach, describe, expect, vi } from "vitest";

const db = vi.hoisted(() => ({ client: null as any }));

vi.mock("~/db.server", async () => {
  const actual = await import("@trigger.dev/database");
  const client = new Proxy(
    {},
    {
      get(_target, property) {
        if (!db.client) throw new Error("Test database not connected");
        const value = Reflect.get(db.client, property);
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  return {
    ...actual,
    prisma: client,
    $replica: client,
    $transaction: (client: any, nameOrFn: unknown, fnOrOptions?: unknown) =>
      actual.$transaction(
        client,
        (typeof nameOrFn === "string" ? fnOrOptions : nameOrFn) as (tx: any) => any
      ),
  };
});
vi.mock("~/env.server", async (importOriginal) => {
  const actual = await importOriginal<typeof EnvServer>();
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    ...actual,
    env: withLegacyEncryptionKeyring({
      ...actual.env,
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      ENVVAR_AVAILABILITY_UI_ENABLED: true,
    }),
  };
});

// The role's grants, per test: the OSS RBAC fallback grants every environment type.
const auth = vi.hoisted(() => ({
  userId: "",
  projectId: "",
  organizationId: "",
  canWrite: (_envType: string) => true,
  canRead: (_envType: string) => true,
}));
vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardLoader: () => undefined,
  dashboardAction: (_options: unknown, handler: any) => (args: any) =>
    handler({
      ...args,
      user: { id: auth.userId },
      ability: {
        can: (action: string, resource: { type: string; envType?: string }) =>
          resource.type === "envvars" &&
          (action !== "write" || auth.canWrite(resource.envType ?? "")) &&
          (action !== "read" || auth.canRead(resource.envType ?? "")),
      },
      context: { projectId: auth.projectId, organizationId: auth.organizationId },
    }),
}));

import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { action } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/route";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_ONLY = { runs: true, builds: false };
const RUNS_AND_BUILDS = { runs: true, builds: true };

async function setup(prisma: PrismaClient) {
  db.client = prisma;
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  Object.assign(auth, {
    userId: user.id,
    projectId: project.id,
    organizationId: organization.id,
    canWrite: () => true,
    canRead: () => true,
  });
  const production = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
  });
  const repository = new EnvironmentVariablesRepository(prisma, prisma);
  expect(
    await repository.create(project.id, {
      override: true,
      environmentIds: [production.id],
      variables: [{ key: "SECRET", value: "value" }],
      isSecret: true,
      availability: RUNS_ONLY,
    })
  ).toEqual({ success: true });
  const variable = await prisma.environmentVariable.findFirstOrThrow({
    where: { projectId: project.id, key: "SECRET" },
  });

  async function stored() {
    const value = await prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId: production.id, variableId: variable.id },
      select: { availableInRuns: true, availableInBuilds: true },
    });
    return { runs: value.availableInRuns, builds: value.availableInBuilds };
  }

  /** Posts the edit dialog's setting-only save to the list route's action. */
  async function postSetAvailability() {
    const formData = new FormData();
    formData.set("action", "set-availability");
    formData.set("id", variable.id);
    formData.set("environmentId", production.id);
    formData.set("availableInRuns", "true");
    formData.set("availableInBuilds", "true");
    formData.set("availabilityTouched", "true");
    const params = {
      organizationSlug: organization.slug,
      projectParam: project.slug,
      envParam: "prod",
    };
    const response: Response = await (action as any)({
      request: new Request(
        `http://localhost/orgs/${organization.slug}/projects/${project.slug}/env/prod/environment-variables`,
        { method: "POST", body: formData }
      ),
      params,
      context: {},
    });
    return (await response.json()) as { success?: boolean; error?: { "": string[] } };
  }

  return { stored, postSetAvailability };
}

describe("the edit dialog's setting-only save", () => {
  afterEach(() => {
    db.client = null;
  });

  // Catches: a role that can write but not read an environment opening a value it can't see to builds.
  postgresTest("refuses an environment the role can write but not read", async ({ prisma }) => {
    const f = await setup(prisma);
    auth.canRead = (envType) => envType !== "PRODUCTION";

    const reply = await f.postSetAvailability();

    expect(reply.error?.[""]).toEqual([
      "You do not have permission to change where values in this environment are available.",
    ]);
    expect(await f.stored()).toEqual(RUNS_ONLY);
  });

  postgresTest("changes the setting for a role that can read and write", async ({ prisma }) => {
    const f = await setup(prisma);

    expect((await f.postSetAvailability()).success).toBe(true);
    expect(await f.stored()).toEqual(RUNS_AND_BUILDS);
  });
});
