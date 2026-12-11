import type * as EnvServer from "~/env.server";
import { afterEach, describe, expect, vi } from "vitest";

// The global client points at each test's database, so the route action and the repository both
// write there. `$transaction` is the database package's own.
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
  const { auditRecordingEnv } = await import("./helpers/auditLogPlugin");
  return auditRecordingEnv({
    env: withLegacyEncryptionKeyring({
      ...actual.env,
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      ENVVAR_AVAILABILITY_UI_ENABLED: true,
    }),
  });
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
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { action } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/route";
import { env } from "~/env.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  enableAuditRecording,
  inAuditedRequest,
  installAuditLogPlugin,
  uninstallAuditLogPlugin,
} from "./helpers/auditLogPlugin";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
  enrollProxyOnlyValue,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };

let disableRecording: (() => Promise<void>) | undefined;

async function setup(prisma: PrismaClient) {
  db.client = prisma;
  const { user, organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  Object.assign(auth, {
    userId: user.id,
    projectId: project.id,
    organizationId: organization.id,
    canWrite: () => true,
    canRead: () => true,
  });
  const environment = (type: RuntimeEnvironmentType, orgMemberId?: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      orgMemberId,
    });
  const production = await environment("PRODUCTION");
  const staging = await environment("STAGING");
  const preview = await environment("PREVIEW");
  const development = await environment("DEVELOPMENT", orgMember.id);
  const branch = await prisma.runtimeEnvironment.update({
    where: { id: (await environment("PREVIEW")).id },
    data: { parentEnvironmentId: preview.id, branchName: "feature-a" },
  });
  const repository = new EnvironmentVariablesRepository(prisma, prisma);
  const { recorded } = installAuditLogPlugin();
  disableRecording = await enableAuditRecording();

  async function create(
    environmentIds: string[],
    key: string,
    availability: { runs: boolean; builds: boolean } = RUNS_AND_BUILDS
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds,
      variables: [{ key, value: "value" }],
      availability,
    });
    expect(result).toEqual({ success: true });
    return (
      await prisma.environmentVariable.findFirstOrThrow({ where: { projectId: project.id, key } })
    ).id;
  }

  // Writes no longer accept it, but a stored Development value can still be Builds only.
  async function createDevelopmentBuildsOnly(key: string) {
    const id = await create([development.id], key);
    await prisma.environmentVariableValue.updateMany({
      where: { environmentId: development.id, variableId: id },
      data: { availableInRuns: false, availableInBuilds: true },
    });
    return id;
  }

  async function stored(environmentId: string, variableId: string) {
    const value = await prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId, variableId },
      select: { availableInRuns: true, availableInBuilds: true },
    });
    return { runs: value.availableInRuns, builds: value.availableInBuilds };
  }

  async function written(environmentId: string, variableId: string) {
    return prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId, variableId },
      select: { version: true, lastUpdatedBy: true },
    });
  }

  /** Events recorded after the setup's creates. */
  async function events() {
    await auditLogs.flush();
    return recorded.map((event) => event.input);
  }
  async function clearEvents() {
    await auditLogs.flush();
    recorded.length = 0;
  }

  return {
    user,
    organization,
    project,
    production,
    staging,
    preview,
    development,
    branch,
    repository,
    create,
    createDevelopmentBuildsOnly,
    stored,
    written,
    events,
    clearEvents,
  };
}

/** Posts the selection bar's form to the list route's action, as the dialog does. */
async function postSetAvailability(
  f: Awaited<ReturnType<typeof setup>>,
  availability: string,
  values: Array<{ id: string; environmentId: string }>
) {
  const formData = new FormData();
  formData.set("action", "set-values-availability");
  formData.set("availability", availability);
  values.forEach((value, index) => {
    formData.set(`values[${index}].id`, value.id);
    formData.set(`values[${index}].environmentId`, value.environmentId);
  });
  const params = {
    organizationSlug: f.organization.slug,
    projectParam: f.project.slug,
    envParam: "prod",
  };
  const url = `http://localhost/orgs/${params.organizationSlug}/projects/${params.projectParam}/env/prod/environment-variables`;
  return inAuditedRequest((): Promise<Response> =>
    (action as any)({
      request: new Request(url, { method: "POST", body: formData }),
      params,
      context: {},
    })
  );
}

async function formErrors(response: Response) {
  return ((await response.json()) as { error?: { "": string[] } }).error?.[""];
}

describe("setting where many values are available", () => {
  afterEach(async () => {
    await disableRecording?.();
    disableRecording = undefined;
    uninstallAuditLogPlugin();
    db.client = null;
  });

  // Catches: a value already set counted as a change or audited, a value outside the selection
  // touched, a branch override not written, or one event that covers several values.
  postgresTest(
    "a mixed selection changes only what differs, with one audit event per changed value",
    async ({ prisma }) =>
      inAuditedRequest(async () => {
        const f = await setup(prisma);
        const api = await f.create([f.production.id, f.staging.id, f.preview.id], "API_URL");
        const token = await f.create([f.production.id, f.branch.id], "TOKEN");
        const already = await f.create([f.production.id], "ALREADY_RUNS", RUNS_ONLY);
        const apiBefore = await f.written(f.production.id, api);
        const alreadyBefore = await f.written(f.production.id, already);
        await f.clearEvents();

        const result = await f.repository.setValuesAvailability(f.project.id, {
          values: [
            { id: api, environmentId: f.production.id },
            { id: api, environmentId: f.staging.id },
            { id: token, environmentId: f.branch.id },
            { id: already, environmentId: f.production.id },
          ],
          choice: "runs",
          userId: f.user.id,
        });

        expect(result).toEqual({
          success: true,
          change: 3,
          developmentRuns: 0,
          unchanged: 1,
          skippedVault: 0,
          skippedDevelopment: 0,
        });
        expect(await f.stored(f.production.id, api)).toEqual(RUNS_ONLY);
        expect(await f.stored(f.staging.id, api)).toEqual(RUNS_ONLY);
        expect(await f.stored(f.branch.id, token)).toEqual(RUNS_ONLY);
        expect(await f.written(f.production.id, api)).toEqual({
          version: apiBefore.version + 1,
          lastUpdatedBy: { type: "user", userId: f.user.id },
        });
        expect(await f.written(f.production.id, already)).toEqual(alreadyBefore);
        // Not selected.
        expect(await f.stored(f.preview.id, api)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.production.id, token)).toEqual(RUNS_AND_BUILDS);

        const recorded = await f.events();
        expect(recorded).toHaveLength(3);
        expect(recorded).toEqual(
          expect.arrayContaining(
            [
              { id: api, name: "API_URL", environment: f.production },
              { id: api, name: "API_URL", environment: f.staging },
              { id: token, name: "TOKEN", environment: f.branch },
            ].map(({ id, name, environment }) =>
              expect.objectContaining({
                category: "envvars",
                action: "envvar.updated",
                organizationId: f.organization.id,
                projectId: f.project.id,
                environmentId: environment.id,
                environmentType: environment.type,
                target: { type: "environment_variable", id, name },
                changes: { availableInBuilds: { before: true, after: false } },
              })
            )
          )
        );
      })
  );

  // Catches: a Vault value written (directly, or a branch value under a Preview value in Vault),
  // a skip that isn't counted, or a skip that stops the rest of the selection.
  postgresTest(
    "values in Secret Proxy are skipped and counted, also through the Preview value",
    async ({ prisma }) =>
      inAuditedRequest(async () => {
        const f = await setup(prisma);
        const sealed = await f.create([f.production.id], "SEALED");
        await enrollProxyOnlyValue(prisma, {
          environmentId: f.production.id,
          variableId: sealed,
          allowedHosts: ["api.example.com"],
        });
        const inherited = await f.create([f.preview.id, f.branch.id], "INHERITED");
        await enrollProxyOnlyValue(prisma, {
          environmentId: f.preview.id,
          variableId: inherited,
          allowedHosts: ["api.example.com"],
        });
        const plain = await f.create([f.production.id], "PLAIN");
        await f.clearEvents();

        const result = await f.repository.setValuesAvailability(f.project.id, {
          values: [
            { id: sealed, environmentId: f.production.id },
            { id: inherited, environmentId: f.branch.id },
            { id: plain, environmentId: f.production.id },
          ],
          choice: "builds",
          userId: f.user.id,
        });

        expect(result).toEqual({
          success: true,
          change: 1,
          developmentRuns: 0,
          unchanged: 0,
          skippedVault: 2,
          skippedDevelopment: 0,
        });
        expect(await f.stored(f.production.id, sealed)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.branch.id, inherited)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.production.id, plain)).toEqual(BUILDS_ONLY);
        expect((await f.events()).map((event) => event.target)).toEqual([
          { type: "environment_variable", id: plain, name: "PLAIN" },
        ]);
      })
  );

  // Catches: a Development value made unavailable everywhere, or its unused builds setting
  // written and audited as a change.
  postgresTest(
    "Development has no builds: Builds skips it, and the others only set runs",
    async ({ prisma }) =>
      inAuditedRequest(async () => {
        const f = await setup(prisma);
        const both = await f.create([f.development.id], "BOTH");
        const builds = await f.createDevelopmentBuildsOnly("BUILDS");
        await f.clearEvents();

        const buildsOnly = await f.repository.setValuesAvailability(f.project.id, {
          values: [{ id: both, environmentId: f.development.id }],
          choice: "builds",
          userId: f.user.id,
        });
        expect(buildsOnly).toMatchObject({
          success: true,
          developmentRuns: 0,
          skippedDevelopment: 1,
        });
        expect(await f.stored(f.development.id, both)).toEqual(RUNS_AND_BUILDS);

        const runsOnly = await f.repository.setValuesAvailability(f.project.id, {
          values: [
            { id: both, environmentId: f.development.id },
            { id: builds, environmentId: f.development.id },
          ],
          choice: "runs",
          userId: f.user.id,
        });
        expect(runsOnly).toMatchObject({
          success: true,
          change: 0,
          developmentRuns: 1,
          unchanged: 1,
        });
        expect(await f.stored(f.development.id, both)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.development.id, builds)).toEqual(RUNS_AND_BUILDS);
        expect((await f.events()).map((event) => event.changes)).toEqual([
          { availableInRuns: { before: false, after: true } },
        ]);

        const unused = await f.createDevelopmentBuildsOnly("UNUSED");
        const runsAndBuilds = await f.repository.setValuesAvailability(f.project.id, {
          values: [{ id: unused, environmentId: f.development.id }],
          choice: "runs-and-builds",
          userId: f.user.id,
        });
        expect(runsAndBuilds).toMatchObject({ success: true, change: 0, developmentRuns: 1 });
        expect(await f.stored(f.development.id, unused)).toEqual(RUNS_AND_BUILDS);
      })
  );

  // Catches: a value deleted before the change failing the batch.
  postgresTest("a value that is already gone is left out", async ({ prisma }) =>
    inAuditedRequest(async () => {
      const f = await setup(prisma);
      const gone = await f.create([f.production.id, f.staging.id], "GONE");
      const kept = await f.create([f.production.id], "KEPT");
      expect(
        await f.repository.deleteValue(f.project.id, { id: gone, environmentId: f.production.id })
      ).toEqual({ success: true });

      const result = await f.repository.setValuesAvailability(f.project.id, {
        values: [
          { id: gone, environmentId: f.production.id },
          { id: kept, environmentId: f.production.id },
        ],
        choice: "runs",
        userId: f.user.id,
      });
      expect(result).toMatchObject({ success: true, change: 1 });
      expect(await f.stored(f.production.id, kept)).toEqual(RUNS_ONLY);
    })
  );

  describe("the list page's action", () => {
    // Catches: a role allowed some environments changing a value in one it can't write, or a
    // refusal that changes the allowed part of the selection anyway.
    postgresTest(
      "refuses the whole selection when the role can't write one of its environments",
      async ({ prisma }) => {
        const f = await setup(prisma);
        const id = await f.create([f.production.id, f.staging.id], "API_URL");
        await f.clearEvents();
        auth.canWrite = (envType) => envType !== "PRODUCTION";

        const refused = await postSetAvailability(f, "runs", [
          { id, environmentId: f.staging.id },
          { id, environmentId: f.production.id },
        ]);
        expect(refused.status).toBe(200);
        expect(await formErrors(refused)).toEqual([
          "Nothing was changed. You do not have permission to change environment variables in Production.",
        ]);
        expect(await f.stored(f.staging.id, id)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.production.id, id)).toEqual(RUNS_AND_BUILDS);
        expect(await f.events()).toEqual([]);

        const allowed = await postSetAvailability(f, "runs", [{ id, environmentId: f.staging.id }]);
        expect(allowed.status).toBe(302);
        expect(new URL(allowed.headers.get("Location")!, "http://localhost").pathname).toBe(
          `/orgs/${f.organization.slug}/projects/${f.project.slug}/env/prod/environment-variables`
        );
        expect(await f.stored(f.staging.id, id)).toEqual(RUNS_ONLY);
        expect(await f.stored(f.production.id, id)).toEqual(RUNS_AND_BUILDS);
        expect((await f.events()).map((event) => event.environmentId)).toEqual([f.staging.id]);
      }
    );

    // Catches: a role that can write but not read an environment opening its values to builds
    // without ever seeing them.
    postgresTest("refuses an environment the role can write but not read", async ({ prisma }) => {
      const f = await setup(prisma);
      const id = await f.create([f.production.id], "SECRET", RUNS_ONLY);
      await f.clearEvents();
      auth.canRead = (envType) => envType !== "PRODUCTION";

      const refused = await postSetAvailability(f, "builds", [
        { id, environmentId: f.production.id },
      ]);
      expect(await formErrors(refused)).toEqual([
        "Nothing was changed. You do not have permission to change environment variables in Production.",
      ]);
      expect(await f.stored(f.production.id, id)).toEqual(RUNS_ONLY);
      expect(await f.events()).toEqual([]);
    });

    // Catches: another member's Development values, or an environment outside the project,
    // changed through a hand-made request.
    postgresTest(
      "refuses another member's Development environment and environments outside the project",
      async ({ prisma }) => {
        const f = await setup(prisma);
        const other = await createTestUser(prisma);
        const otherMember = await prisma.orgMember.create({
          data: { organizationId: f.organization.id, userId: other.id, role: "MEMBER" },
        });
        const theirs = await createRuntimeEnvironment(prisma, {
          projectId: f.project.id,
          organizationId: f.organization.id,
          type: "DEVELOPMENT",
          orgMemberId: otherMember.id,
        });
        const id = await f.create([theirs.id, f.production.id], "THEIRS");
        const elsewhere = await createTestOrgProjectWithMember(prisma);
        const elsewhereProduction = await createRuntimeEnvironment(prisma, {
          projectId: elsewhere.project.id,
          organizationId: elsewhere.organization.id,
          type: "PRODUCTION",
        });
        expect(
          await f.repository.create(elsewhere.project.id, {
            override: true,
            environmentIds: [elsewhereProduction.id],
            variables: [{ key: "FOREIGN", value: "value" }],
          })
        ).toEqual({ success: true });
        const foreign = (
          await prisma.environmentVariable.findFirstOrThrow({
            where: { projectId: elsewhere.project.id, key: "FOREIGN" },
          })
        ).id;

        const notOwner = await postSetAvailability(f, "runs", [
          { id, environmentId: theirs.id },
          { id, environmentId: f.production.id },
        ]);
        expect(await formErrors(notOwner)).toEqual([
          "Nothing was changed. A Development environment that belongs to another member is not writable by you.",
        ]);
        const outside = await postSetAvailability(f, "runs", [
          { id: foreign, environmentId: elsewhereProduction.id },
        ]);
        expect(await formErrors(outside)).toEqual([
          "Nothing was changed. A selected value's environment was not found in this project.",
        ]);
        expect(await f.stored(theirs.id, id)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(f.production.id, id)).toEqual(RUNS_AND_BUILDS);
        expect(await f.stored(elsewhereProduction.id, foreign)).toEqual(RUNS_AND_BUILDS);
      }
    );

    // Catches: the action reachable while the Available in UI is off.
    postgresTest("is not found while the Available in UI is off", async ({ prisma }) => {
      const f = await setup(prisma);
      const id = await f.create([f.production.id], "API_URL");

      env.ENVVAR_AVAILABILITY_UI_ENABLED = false;
      const response = await postSetAvailability(f, "runs", [
        { id, environmentId: f.production.id },
      ]).finally(() => {
        env.ENVVAR_AVAILABILITY_UI_ENABLED = true;
      });
      expect(response.status).toBe(404);
      expect(await formErrors(response)).toEqual(["This action is not available."]);
      expect(await f.stored(f.production.id, id)).toEqual(RUNS_AND_BUILDS);
    });
  });
});
