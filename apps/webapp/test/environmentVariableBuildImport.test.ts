import { createStandalonePostgresContainer } from "@internal/testcontainers";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Database from "~/db.server";
import type * as Route from "~/routes/api.v1.projects.$projectRef.envvars.$slug.import";
import type * as CreateRoute from "~/routes/api.v1.projects.$projectRef.envvars.$slug";
import type * as ValueRoute from "~/routes/api.v1.projects.$projectRef.envvars.$slug.$name";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import type * as Repository from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { HIDDEN_FROM_BUILDS_ERROR } from "~/v3/environmentVariables/repository";
import type * as EnvironmentEncryption from "~/services/environmentEncryption/service.server";
import { resolveEncryptionKeyring } from "~/utils/encryptionKeyring.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };
const FULL_KEY = ["read:envvars", "write:envvars"];
const BUILD_KEY = ["read:deployments", "write:deployments", "read:buildEnvVars", "write:envvars"];
const BUILD_SCOPED_KEYS: [string, string[]][] = [
  ["read:buildEnvVars with write:envvars", BUILD_KEY],
  [
    "a Deploy only key from the cutoff",
    ["read:deployments", "write:deployments", "read:buildEnvVars", "write:buildEnvVars"],
  ],
  ["write:buildEnvVars alone", ["write:buildEnvVars"]],
  ["read:envvars with write:buildEnvVars", ["read:envvars", "write:buildEnvVars"]],
];

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let repositoryModule: typeof Repository;
let route: typeof Route;
let environmentEncryption: typeof EnvironmentEncryption;
let createRoute: typeof CreateRoute;
let valueRoute: typeof ValueRoute;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("DIRECT_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
  repositoryModule =
    await import("~/v3/environmentVariables/environmentVariablesRepository.server");
  route = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.import");
  environmentEncryption = await import("~/services/environmentEncryption/service.server");
  createRoute = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug");
  valueRoute = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name");
}, 120_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

async function setup() {
  const prisma = database.prisma;
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const repository = new repositoryModule.EnvironmentVariablesRepository(prisma, database.$replica);

  const environment = (type: RuntimeEnvironmentType, slug: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      slug,
    });
  const prod = await environment("PRODUCTION", "prod");
  const preview = await environment("PREVIEW", "preview");
  const branch = await prisma.runtimeEnvironment.update({
    where: { id: (await environment("PREVIEW", uniqueId("branch"))).id },
    data: { parentEnvironmentId: preview.id, branchName: "feature-x" },
  });

  async function set(
    environmentId: string,
    key: string,
    value: string,
    availability?: EnvironmentVariableAvailability
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds: [environmentId],
      variables: [{ key, value }],
      availability,
      lastUpdatedBy: { type: "user", userId: user.id },
    });
    expect(result).toEqual({ success: true });
  }

  async function toVault(environmentId: string, key: string) {
    const variable = await prisma.environmentVariable.findFirstOrThrow({
      where: { projectId: project.id, key },
    });
    expect(
      await repository.saveVaultValue(project.id, {
        id: variable.id,
        environmentId,
        policy: { allowedHosts: ["api.example.com"] },
        userId: user.id,
      })
    ).toEqual({ success: true });
  }

  async function keyFor(environmentId: string, scopes: string[]) {
    const key = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        name: scopes.join(" "),
        keyHash: createHash("sha256").update(key).digest("hex"),
        lastFour: key.slice(-4),
        runtimeEnvironmentId: environmentId,
        createdByUserId: user.id,
        scopes,
      },
    });
    return key;
  }

  async function values(environmentId: string) {
    const { variables } = await repository.resolveEnvironmentVariables(project.id, environmentId);
    return Object.fromEntries(variables.map((v) => [v.key, v.value]));
  }

  async function stored(environmentId: string, key: string) {
    return prisma.environmentVariableValue.findFirst({
      where: { environmentId, variable: { projectId: project.id, key } },
      select: { version: true, isSecret: true, availableInRuns: true, availableInBuilds: true },
    });
  }

  async function deployment(environmentId: string) {
    return prisma.workerDeployment.create({
      data: {
        friendlyId: uniqueId("deployment"),
        shortCode: uniqueId("sc"),
        version: uniqueId("v"),
        contentHash: "hash",
        projectId: project.id,
        environmentId,
      },
    });
  }

  async function skippedOn(deploymentId: string) {
    return (
      await prisma.workerDeployment.findFirstOrThrow({
        where: { id: deploymentId },
        select: { syncSkippedEnvVars: true },
      })
    ).syncSkippedEnvVars;
  }

  async function importVars(
    key: string,
    body: Record<string, unknown>,
    target: { slug: string; branch?: string } = { slug: "prod" }
  ) {
    const response = await route.action({
      request: new Request("https://api.example.com/import", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          ...(target.branch ? { "x-trigger-branch": target.branch } : {}),
        },
        body: JSON.stringify(body),
      }),
      params: { projectRef: project.externalRef, slug: target.slug },
      context: {},
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  }

  async function write(
    key: string,
    method: "POST" | "PUT" | "DELETE",
    name: string,
    value?: string,
    target: { slug: string; branch?: string } = { slug: "prod" }
  ) {
    const request = new Request("https://api.example.com/envvars", {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...(target.branch ? { "x-trigger-branch": target.branch } : {}),
      },
      body:
        method === "DELETE"
          ? undefined
          : JSON.stringify(method === "POST" ? { name, value } : { value }),
    });
    const params = { projectRef: project.externalRef, slug: target.slug };
    const response =
      method === "POST"
        ? await createRoute.action({ request, params, context: {} })
        : await valueRoute.action({ request, params: { ...params, name }, context: {} });
    if (!response) throw new Error(`no response for ${method}`);
    return { status: response.status, body: await response.json() };
  }

  return {
    project,
    prod,
    preview,
    branch,
    set,
    toVault,
    keyFor,
    values,
    stored,
    deployment,
    skippedOn,
    importVars,
    write,
  };
}

async function untilBlockedBy(pid: number, failure: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [{ waiting }] = await database.prisma.$queryRaw<[{ waiting: number }]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiting > 0) return;
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("an import from a build", () => {
  // Catches: a build overwriting a value it cannot read, or the response naming it.
  it("creates and updates names builds can read, and skips Runs only and Vault names", async () => {
    const f = await setup();
    await f.set(f.prod.id, "BUILD_VISIBLE", "old");
    await f.set(f.prod.id, "BUILDS_ONLY", "old", BUILDS_ONLY);
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    await f.set(f.prod.id, "IN_VAULT", "vault-secret");
    await f.toVault(f.prod.id, "IN_VAULT");
    const vaultBefore = await f.stored(f.prod.id, "IN_VAULT");
    const runsOnlyBefore = await f.stored(f.prod.id, "RUNS_ONLY");

    const response = await f.importVars(await f.keyFor(f.prod.id, FULL_KEY), {
      variables: {
        NEW_NAME: "new",
        BUILD_VISIBLE: "synced",
        BUILDS_ONLY: "synced",
        RUNS_ONLY: "from-build",
        IN_VAULT: "from-build",
      },
      override: true,
      fromBuild: {},
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, skippedCount: 2 });
    expect(response.text).not.toContain("RUNS_ONLY");
    expect(response.text).not.toContain("IN_VAULT");
    expect(await f.values(f.prod.id)).toMatchObject({
      NEW_NAME: "new",
      BUILD_VISIBLE: "synced",
      BUILDS_ONLY: "synced",
      RUNS_ONLY: "runtime-secret",
    });
    expect(await f.stored(f.prod.id, "NEW_NAME")).toMatchObject({
      availableInRuns: true,
      availableInBuilds: true,
    });
    expect(await f.stored(f.prod.id, "RUNS_ONLY")).toEqual(runsOnlyBefore);
    expect(await f.stored(f.prod.id, "IN_VAULT")).toEqual(vaultBefore);
  });

  // Catches: an older CLI with a build-scoped key still overwriting Runs only names.
  it("counts as from a build when the key reads only build variables", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);

    const response = await f.importVars(await f.keyFor(f.prod.id, BUILD_KEY), {
      variables: { RUNS_ONLY: "from-build", SYNCED: "value" },
      override: true,
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, skippedCount: 1 });
    expect(await f.values(f.prod.id)).toMatchObject({
      RUNS_ONLY: "runtime-secret",
      SYNCED: "value",
    });
  });

  // Catches: the skip leaking into imports that are not from a build.
  it("leaves other imports unchanged: they still overwrite Runs only names", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);

    const response = await f.importVars(await f.keyFor(f.prod.id, FULL_KEY), {
      variables: { RUNS_ONLY: "imported" },
      override: true,
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    expect(await f.values(f.prod.id)).toMatchObject({ RUNS_ONLY: "imported" });
    expect(await f.stored(f.prod.id, "RUNS_ONLY")).toMatchObject({
      availableInRuns: true,
      availableInBuilds: false,
    });
  });

  // Catches: the secret call of a sync writing a hidden name, or the two calls' names not merging.
  it("skips in both the secret and the non-secret call and records each name once", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    await f.set(f.prod.id, "SECRET_RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    const deployment = await f.deployment(f.prod.id);
    const key = await f.keyFor(f.prod.id, BUILD_KEY);
    const fromBuild = { deploymentId: deployment.friendlyId };

    const plain = await f.importVars(key, {
      variables: { RUNS_ONLY: "x", PLAIN: "plain" },
      override: true,
      fromBuild,
    });
    const secret = await f.importVars(key, {
      variables: { SECRET_RUNS_ONLY: "x", SECRET: "secret" },
      override: true,
      isSecret: true,
      fromBuild,
    });
    const retried = await f.importVars(key, {
      variables: { SECRET_RUNS_ONLY: "x", SECRET: "secret" },
      override: true,
      isSecret: true,
      fromBuild,
    });

    expect([plain, secret, retried].map((r) => r.body)).toEqual([
      { success: true, skippedCount: 1 },
      { success: true, skippedCount: 1 },
      { success: true, skippedCount: 1 },
    ]);
    expect(await f.stored(f.prod.id, "SECRET")).toMatchObject({ isSecret: true });
    expect(await f.stored(f.prod.id, "SECRET_RUNS_ONLY")).toMatchObject({ isSecret: false });
    expect(await f.values(f.prod.id)).toMatchObject({
      RUNS_ONLY: "runtime-secret",
      SECRET_RUNS_ONLY: "runtime-secret",
    });
    expect(await f.skippedOn(deployment.id)).toEqual(["RUNS_ONLY", "SECRET_RUNS_ONLY"]);
  });

  // Catches: a branch overriding a parent's Runs only or Vault name, a build writing the
  // parent's Runs only values through parentVariables, or a branch's own value judged by its parent's.
  it("on a branch, skips names whose effective value builds cannot read", async () => {
    const f = await setup();
    await f.set(f.preview.id, "PARENT_RUNS_ONLY", "parent-secret", RUNS_ONLY);
    await f.set(f.preview.id, "PARENT_VAULT", "parent-vault");
    await f.set(f.preview.id, "PARENT_SHARED", "old");
    await f.set(f.preview.id, "OWN_OVER_RUNS_ONLY", "parent-secret", RUNS_ONLY);
    await f.set(f.branch.id, "OWN_OVER_RUNS_ONLY", "old", RUNS_AND_BUILDS);
    await f.set(f.preview.id, "OWN_UNDER_VAULT", "parent-vault");
    await f.set(f.branch.id, "OWN_UNDER_VAULT", "branch-own", RUNS_AND_BUILDS);
    await f.toVault(f.preview.id, "PARENT_VAULT");
    await f.toVault(f.preview.id, "OWN_UNDER_VAULT");
    const ownUnderVaultBefore = await f.stored(f.branch.id, "OWN_UNDER_VAULT");
    const deployment = await f.deployment(f.branch.id);

    const response = await f.importVars(
      await f.keyFor(f.preview.id, BUILD_KEY),
      {
        variables: {
          PARENT_RUNS_ONLY: "branch",
          PARENT_VAULT: "branch",
          BRANCH_NEW: "new",
          OWN_OVER_RUNS_ONLY: "synced",
          OWN_UNDER_VAULT: "synced",
        },
        parentVariables: { PARENT_RUNS_ONLY: "parent", PARENT_SHARED: "synced" },
        override: true,
        fromBuild: { deploymentId: deployment.friendlyId },
      },
      { slug: "preview", branch: "feature-x" }
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, skippedCount: 3, parentSucceeded: true });
    expect(await f.stored(f.branch.id, "PARENT_RUNS_ONLY")).toBeNull();
    expect(await f.stored(f.branch.id, "PARENT_VAULT")).toBeNull();
    expect(await f.stored(f.branch.id, "BRANCH_NEW")).toMatchObject({ availableInBuilds: true });
    expect(await f.stored(f.branch.id, "OWN_UNDER_VAULT")).toEqual(ownUnderVaultBefore);
    expect(await f.values(f.branch.id)).toMatchObject({ OWN_OVER_RUNS_ONLY: "synced" });
    expect(await f.values(f.preview.id)).toMatchObject({
      PARENT_RUNS_ONLY: "parent-secret",
      PARENT_SHARED: "synced",
    });
    expect(await f.skippedOn(deployment.id)).toEqual([
      "OWN_UNDER_VAULT",
      "PARENT_RUNS_ONLY",
      "PARENT_VAULT",
    ]);
  });

  // Catches: a parent skip listed for a name the branch build read from the branch's own value.
  it("does not list a parent skip for a name the same sync wrote to the branch for builds", async () => {
    const f = await setup();
    await f.set(f.preview.id, "FOO", "parent-secret", RUNS_ONLY);
    await f.set(f.branch.id, "FOO", "old", RUNS_AND_BUILDS);
    await f.set(f.preview.id, "PARENT_ONLY", "parent-secret", RUNS_ONLY);
    const deployment = await f.deployment(f.branch.id);
    const notWritten = await f.deployment(f.branch.id);
    const key = await f.keyFor(f.preview.id, BUILD_KEY);
    const branch = { slug: "preview", branch: "feature-x" };

    const response = await f.importVars(
      key,
      {
        variables: { FOO: "branch" },
        parentVariables: { FOO: "parent", PARENT_ONLY: "parent" },
        override: true,
        fromBuild: { deploymentId: deployment.friendlyId },
      },
      branch
    );
    const alreadySet = await f.importVars(
      key,
      {
        variables: { FOO: "again" },
        parentVariables: { FOO: "parent" },
        fromBuild: { deploymentId: notWritten.friendlyId },
      },
      branch
    );

    expect(response.body).toEqual({ success: true, skippedCount: 1, parentSucceeded: true });
    expect(await f.skippedOn(deployment.id)).toEqual(["PARENT_ONLY"]);
    expect(alreadySet.body).toEqual({ success: true, skippedCount: 1, parentSucceeded: true });
    expect(await f.skippedOn(notWritten.id)).toEqual(["FOO"]);
    expect(await f.values(f.branch.id)).toMatchObject({ FOO: "branch" });
    expect(await f.values(f.preview.id)).toMatchObject({ FOO: "parent-secret" });
  });

  // Catches: a blank branch value the import dropped hiding the parent skip for the same name.
  it("lists a parent skip for a name whose blank branch value was dropped", async () => {
    const f = await setup();
    await f.set(f.preview.id, "TOKEN", "parent-secret", RUNS_ONLY);
    await f.set(f.branch.id, "TOKEN", "old", RUNS_AND_BUILDS);
    const deployment = await f.deployment(f.branch.id);
    const key = await f.keyFor(f.preview.id, BUILD_KEY);

    const response = await f.importVars(
      key,
      {
        variables: { TOKEN: "", OTHER: "new" },
        parentVariables: { TOKEN: "replacement" },
        override: true,
        fromBuild: { deploymentId: deployment.friendlyId },
      },
      { slug: "preview", branch: "feature-x" }
    );

    expect(response.body).toEqual({ success: true, skippedCount: 1, parentSucceeded: true });
    expect(await f.skippedOn(deployment.id)).toEqual(["TOKEN"]);
    expect(await f.values(f.branch.id)).toMatchObject({ TOKEN: "old", OTHER: "new" });
    expect(await f.values(f.preview.id)).toMatchObject({ TOKEN: "parent-secret" });
  });

  // Catches: a branch import reporting success for parent variables that were not imported.
  it("says whether the parent variables were imported", async () => {
    const f = await setup();
    await f.set(f.preview.id, "PARENT_SET", "old");
    await f.set(f.preview.id, "PARENT_HIDDEN", "secret", RUNS_ONLY);
    const key = await f.keyFor(f.preview.id, BUILD_KEY);
    const branch = { slug: "preview", branch: "feature-x" };

    const parentFailed = await f.importVars(
      key,
      { variables: { BRANCH_ONLY: "b" }, parentVariables: { PARENT_SET: "new" } },
      branch
    );
    const parentImported = await f.importVars(
      key,
      { variables: { BRANCH_TOO: "b" }, parentVariables: { PARENT_NEW: "p" } },
      branch
    );

    const parentOnlySkipped = await f.importVars(
      key,
      { variables: { BRANCH_THREE: "b" }, parentVariables: { PARENT_HIDDEN: "x" }, override: true },
      branch
    );

    expect(parentFailed.body).toEqual({ success: true, skippedCount: 0, parentSucceeded: false });
    expect(parentOnlySkipped.body).toEqual({
      success: true,
      skippedCount: 1,
      parentSucceeded: true,
    });
    expect(parentImported.body).toEqual({ success: true, skippedCount: 0, parentSucceeded: true });
    expect(await f.values(f.preview.id)).toMatchObject({ PARENT_SET: "old", PARENT_NEW: "p" });
    expect(await f.stored(f.branch.id, "BRANCH_ONLY")).not.toBeNull();
  });

  // Catches: override false answering 409 with the name of a variable builds cannot read.
  it("with override false, skips a hidden name instead of reporting it as already set", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    await f.set(f.prod.id, "BUILD_VISIBLE", "old");
    const key = await f.keyFor(f.prod.id, BUILD_KEY);

    const skipped = await f.importVars(key, { variables: { RUNS_ONLY: "x", NEW_NAME: "new" } });
    expect(skipped.status).toBe(200);
    expect(skipped.body).toEqual({ success: true, skippedCount: 1 });

    const conflict = await f.importVars(key, { variables: { RUNS_ONLY: "x", BUILD_VISIBLE: "x" } });
    expect(conflict.status).toBe(400);
    expect(conflict.text).toContain("BUILD_VISIBLE");
    expect(conflict.text).not.toContain("RUNS_ONLY");
  });

  // Catches: a deployment id from another environment or project being written to, or the
  // refusal telling it apart from an id that does not exist.
  it("refuses a deployment outside the environment the same way as an unknown one", async () => {
    const f = await setup();
    const other = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    const key = await f.keyFor(f.prod.id, BUILD_KEY);
    const otherEnvironment = await f.deployment(f.preview.id);
    const otherProject = await other.deployment(other.prod.id);

    const responses = await Promise.all(
      [otherEnvironment.friendlyId, otherProject.friendlyId, "deployment_missing"].map(
        (deploymentId) =>
          f.importVars(key, {
            variables: { RUNS_ONLY: "x", NEW_NAME: "new" },
            override: true,
            fromBuild: { deploymentId },
          })
      )
    );

    expect(responses.map(({ status, body }) => ({ status, body }))).toEqual(
      Array(3).fill({ status: 404, body: { error: "Deployment not found" } })
    );
    expect(await f.stored(f.prod.id, "NEW_NAME")).toBeNull();
    expect(await f.skippedOn(otherEnvironment.id)).toEqual([]);
    expect(await other.skippedOn(otherProject.id)).toEqual([]);
  });

  // Catches: a value turned Runs only after the import's first check being overwritten anyway.
  it("checks again under the variable's lock before writing", async () => {
    const f = await setup();
    await f.set(f.prod.id, "TURNED_RUNS_ONLY", "runtime-secret");
    const key = await f.keyFor(f.prod.id, BUILD_KEY);

    const rival = new Client({ connectionString: container.url });
    await rival.connect();
    try {
      await rival.query("BEGIN");
      await rival.query(
        `SELECT id FROM "EnvironmentVariable" WHERE "projectId" = $1 AND key = 'TURNED_RUNS_ONLY' FOR UPDATE`,
        [f.project.id]
      );
      const {
        rows: [{ pid }],
      } = await rival.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const imported = f.importVars(key, {
        variables: { TURNED_RUNS_ONLY: "from-build" },
        override: true,
      });
      await untilBlockedBy(pid, "the import never waited on the variable");
      await rival.query(
        `UPDATE "EnvironmentVariableValue" SET "availableInBuilds" = false
         WHERE "environmentId" = $1
           AND "variableId" = (SELECT id FROM "EnvironmentVariable" WHERE "projectId" = $2 AND key = 'TURNED_RUNS_ONLY')`,
        [f.prod.id, f.project.id]
      );
      await rival.query("COMMIT");

      const response = await imported;
      expect(response.body).toEqual({ success: true, skippedCount: 1 });
      expect(await f.values(f.prod.id)).toMatchObject({ TURNED_RUNS_ONLY: "runtime-secret" });
    } finally {
      await rival.end();
    }
  });
});

describe("single-variable writes with a build-scoped key", () => {
  const refused = { status: 403, body: { error: HIDDEN_FROM_BUILDS_ERROR } };
  const ok = { status: 200, body: { success: true } };

  // Catches: a build-scoped key changing or deleting a value it cannot read through the routes that
  // write one variable, or refused a value builds can read.
  it.each(BUILD_SCOPED_KEYS)(
    "with %s, refuses Runs only and Vault targets and allows the rest",
    async (_, scopes) => {
      const f = await setup();
      await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
      await f.set(f.prod.id, "IN_VAULT", "vault-secret");
      await f.toVault(f.prod.id, "IN_VAULT");
      await f.set(f.prod.id, "BUILD_VISIBLE", "old");
      await f.set(f.prod.id, "DELETE_ME", "old");
      const vaultBefore = await f.stored(f.prod.id, "IN_VAULT");
      const key = await f.keyFor(f.prod.id, scopes);

      expect(
        await Promise.all([
          f.write(key, "POST", "RUNS_ONLY", "x"),
          f.write(key, "PUT", "RUNS_ONLY", "x"),
          f.write(key, "DELETE", "RUNS_ONLY"),
          f.write(key, "POST", "IN_VAULT", "x"),
          f.write(key, "PUT", "IN_VAULT", "x"),
          f.write(key, "DELETE", "IN_VAULT"),
        ])
      ).toEqual(Array(6).fill(refused));
      expect(await f.values(f.prod.id)).toMatchObject({ RUNS_ONLY: "runtime-secret" });
      expect(await f.stored(f.prod.id, "IN_VAULT")).toEqual(vaultBefore);

      expect(await f.write(key, "POST", "NEW_NAME", "new")).toEqual(ok);
      expect(await f.write(key, "PUT", "BUILD_VISIBLE", "updated")).toEqual(ok);
      expect(await f.write(key, "DELETE", "DELETE_ME")).toEqual(ok);
      expect(await f.values(f.prod.id)).toMatchObject({
        NEW_NAME: "new",
        BUILD_VISIBLE: "updated",
      });
      expect(await f.stored(f.prod.id, "DELETE_ME")).toBeNull();
    }
  );

  // Catches: a branch name that inherits a Runs only Preview value being written through the branch.
  it.each(BUILD_SCOPED_KEYS)(
    "with %s, refuses a branch name whose Preview value is Runs only",
    async (_, scopes) => {
      const f = await setup();
      await f.set(f.preview.id, "PARENT_RUNS_ONLY", "parent-secret", RUNS_ONLY);
      const key = await f.keyFor(f.preview.id, scopes);
      const branch = { slug: "preview", branch: "feature-x" };

      expect(await f.write(key, "POST", "PARENT_RUNS_ONLY", "x", branch)).toEqual(refused);
      expect(await f.write(key, "PUT", "PARENT_RUNS_ONLY", "x", branch)).toEqual(refused);
      expect(await f.stored(f.branch.id, "PARENT_RUNS_ONLY")).toBeNull();
    }
  );

  // Catches: the refusal reaching keys that can read every variable.
  it("leaves keys that read every variable unchanged", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    await f.set(f.prod.id, "RUNS_ONLY_TO_DELETE", "runtime-secret", RUNS_ONLY);
    const key = await f.keyFor(f.prod.id, FULL_KEY);

    expect(await f.write(key, "PUT", "RUNS_ONLY", "changed")).toEqual(ok);
    expect(await f.write(key, "DELETE", "RUNS_ONLY_TO_DELETE")).toEqual(ok);
    expect(await f.values(f.prod.id)).toMatchObject({ RUNS_ONLY: "changed" });
    expect(await f.stored(f.prod.id, "RUNS_ONLY_TO_DELETE")).toBeNull();
  });
});

describe("an import with a build-scoped key", () => {
  // Catches: an import from a key with write:buildEnvVars refused, or overwriting a value builds
  // cannot read.
  it.each(BUILD_SCOPED_KEYS)(
    "with %s, writes names builds can read and skips the rest",
    async (_, scopes) => {
      const f = await setup();
      await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
      await f.set(f.prod.id, "IN_VAULT", "vault-secret");
      await f.toVault(f.prod.id, "IN_VAULT");
      const vaultBefore = await f.stored(f.prod.id, "IN_VAULT");

      const response = await f.importVars(await f.keyFor(f.prod.id, scopes), {
        variables: { RUNS_ONLY: "x", IN_VAULT: "x", SYNCED: "value" },
        override: true,
      });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ success: true, skippedCount: 2 });
      expect(await f.values(f.prod.id)).toMatchObject({
        RUNS_ONLY: "runtime-secret",
        SYNCED: "value",
      });
      expect(await f.stored(f.prod.id, "IN_VAULT")).toEqual(vaultBefore);
    }
  );
});

describe("write:buildEnvVars on routes that don't accept it", () => {
  // Catches: a route that checks only write:envvars or read:envvars letting a build-scoped key in.
  it.each([
    ["a Secret Proxy write", "PUT", "secretProxy"],
    ["the variable list", "GET", "list"],
    ["an environment's variables", "GET", "environment"],
    ["one variable's value", "GET", "value"],
  ] as const)("refuses it on %s", async (_, method, routeName) => {
    const f = await setup();
    await f.set(f.prod.id, "BUILD_VISIBLE", "value");
    const before = await f.stored(f.prod.id, "BUILD_VISIBLE");
    const key = await f.keyFor(f.prod.id, ["write:buildEnvVars"]);
    const params = { projectRef: f.project.externalRef, slug: "prod" };
    const request = new Request("https://api.example.com/envvars", {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body:
        method === "PUT"
          ? JSON.stringify({ value: "x", policy: { allowedHosts: ["api.example.com"] } })
          : undefined,
    });
    const call = {
      secretProxy: async () =>
        (
          await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name.secret-proxy")
        ).action({ request, params: { ...params, name: "BUILD_VISIBLE" }, context: {} }),
      list: async () =>
        (await import("~/routes/api.v1.projects.$projectRef.envvars")).loader({
          request,
          params,
          context: {},
        }),
      environment: () => createRoute.loader({ request, params, context: {} }),
      value: () =>
        valueRoute.loader({ request, params: { ...params, name: "BUILD_VISIBLE" }, context: {} }),
    }[routeName];

    const response = await call().catch((thrown: unknown) => {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    });
    expect(response?.status).toBe(403);
    // Refused by its scope check, before Secret Proxy turns away every key.
    expect(await response?.text()).not.toContain("personal login");
    expect(await f.stored(f.prod.id, "BUILD_VISIBLE")).toEqual(before);
  });
});

describe("an import from a build, edge cases", () => {
  // Catches: a hidden name sent with an empty value, or next to a blank one, failing the import or
  // going uncounted.
  it("counts a hidden name sent with an empty value as skipped", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    const key = await f.keyFor(f.prod.id, BUILD_KEY);

    const alone = await f.importVars(key, { variables: { RUNS_ONLY: "" }, override: true });
    const withOthers = await f.importVars(key, {
      variables: { RUNS_ONLY: "", NEW_NAME: "new" },
      override: true,
    });
    const withBlank = await f.importVars(key, {
      variables: { RUNS_ONLY: "local", OPTIONAL_CONFIG: "" },
      override: true,
    });

    expect([alone.status, alone.body]).toEqual([200, { success: true, skippedCount: 1 }]);
    expect(withOthers.body).toEqual({ success: true, skippedCount: 1 });
    expect([withBlank.status, withBlank.body]).toEqual([200, { success: true, skippedCount: 1 }]);
    expect(await f.values(f.prod.id)).toMatchObject({
      RUNS_ONLY: "runtime-secret",
      NEW_NAME: "new",
    });
  });

  // Catches: a build-scoped key escaping the skip through the multipart (.env file) upload.
  it("skips hidden names in a multipart upload from a build-scoped key", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    const form = new FormData();
    form.append("variables", new File(["RUNS_ONLY=from-build\nNEW_NAME=new\n"], ".env"));
    form.append("override", "true");

    const response = await route.action({
      request: new Request("https://api.example.com/import", {
        method: "POST",
        headers: { Authorization: `Bearer ${await f.keyFor(f.prod.id, BUILD_KEY)}` },
        body: form,
      }),
      params: { projectRef: f.project.externalRef, slug: "prod" },
      context: {},
    });

    expect(await response.json()).toEqual({ success: true, skippedCount: 1 });
    expect(await f.values(f.prod.id)).toMatchObject({
      RUNS_ONLY: "runtime-secret",
      NEW_NAME: "new",
    });
  });

  // Catches: a key that may only write variables annotating a deployment.
  it("needs deployment write access to record on a deployment", async () => {
    const f = await setup();
    await f.set(f.prod.id, "RUNS_ONLY", "runtime-secret", RUNS_ONLY);
    const deployment = await f.deployment(f.prod.id);

    const response = await f.importVars(await f.keyFor(f.prod.id, ["write:envvars"]), {
      variables: { RUNS_ONLY: "x", NEW_NAME: "new" },
      override: true,
      fromBuild: { deploymentId: deployment.friendlyId },
    });

    expect(response.status).toBe(403);
    expect(await f.stored(f.prod.id, "NEW_NAME")).toBeNull();
    expect(await f.skippedOn(deployment.id)).toEqual([]);
  });

  // Catches: a build overwriting a name another request creates as Runs only while the import runs.
  it("skips a name created Runs only while the import waits for it", async () => {
    const f = await setup();
    const key = await f.keyFor(f.prod.id, BUILD_KEY);
    const rival = new Client({ connectionString: container.url });
    await rival.connect();
    try {
      await rival.query("BEGIN");
      const variableId = uniqueId("var");
      await rival.query(
        `INSERT INTO "EnvironmentVariable" (id, "friendlyId", key, "projectId", "updatedAt") VALUES ($1, $2, 'CREATED_MEANWHILE', $3, now())`,
        [variableId, uniqueId("envvar"), f.project.id]
      );
      await rival.query(
        `INSERT INTO "EnvironmentVariableValue" (id, "variableId", "environmentId", "availableInRuns", "availableInBuilds", "updatedAt") VALUES ($1, $2, $3, true, false, now())`,
        [uniqueId("value"), variableId, f.prod.id]
      );
      const {
        rows: [{ pid }],
      } = await rival.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const imported = f.importVars(key, {
        variables: { CREATED_MEANWHILE: "from-build" },
        override: true,
      });
      await untilBlockedBy(pid, "the import never waited on the new name");
      await rival.query("COMMIT");

      const response = await imported;
      expect([response.status, response.body]).toEqual([200, { success: true, skippedCount: 1 }]);
      expect(await f.stored(f.prod.id, "CREATED_MEANWHILE")).toMatchObject({
        version: 1,
        availableInBuilds: false,
      });
      expect(
        await database.prisma.secretStore.count({
          where: { key: { contains: "CREATED_MEANWHILE" } },
        })
      ).toBe(0);
    } finally {
      await rival.end();
    }
  });

  // Catches: override false not holding for a name another request creates, visible to builds,
  // while the import waits for it.
  it("keeps override false for a name created meanwhile that builds can read", async () => {
    const f = await setup();
    const key = await f.keyFor(f.prod.id, BUILD_KEY);
    const rival = new Client({ connectionString: container.url });
    await rival.connect();
    try {
      await rival.query("BEGIN");
      const variableId = uniqueId("var");
      await rival.query(
        `INSERT INTO "EnvironmentVariable" (id, "friendlyId", key, "projectId", "updatedAt") VALUES ($1, $2, 'VISIBLE_MEANWHILE', $3, now())`,
        [variableId, uniqueId("envvar"), f.project.id]
      );
      await rival.query(
        `INSERT INTO "EnvironmentVariableValue" (id, "variableId", "environmentId", "availableInRuns", "availableInBuilds", "updatedAt") VALUES ($1, $2, $3, true, true, now())`,
        [uniqueId("value"), variableId, f.prod.id]
      );
      const {
        rows: [{ pid }],
      } = await rival.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const imported = f.importVars(key, { variables: { VISIBLE_MEANWHILE: "from-build" } });
      await untilBlockedBy(pid, "the import never waited on the new name");
      await rival.query("COMMIT");

      const response = await imported;
      expect(response.status).toBe(409);
      expect(await f.stored(f.prod.id, "VISIBLE_MEANWHILE")).toMatchObject({ version: 1 });
      expect(
        await database.prisma.secretStore.count({
          where: { key: { contains: "VISIBLE_MEANWHILE" } },
        })
      ).toBe(0);
    } finally {
      await rival.end();
    }
  });
});

describe("an import from a build, racing a new name", () => {
  // Catches: the visibility check running before the variable row exists, so a name another
  // request creates as Runs only in between is overwritten.
  it("skips a name created Runs only after its first lock and before its write", async () => {
    const f = await setup();
    const prisma = database.prisma;
    const keyring = resolveEncryptionKeyring(undefined, "0123456789abcdef0123456789abcdef");
    const encryption = new environmentEncryption.EnvironmentEncryptionService({
      db: prisma,
      transaction: (fn) => database.$transaction(prisma, fn),
      keyring,
      writesEnabled: true,
      defaultWrappingPolicy: {
        wrappingProvider: "PLATFORM_KEYRING",
        wrappingKeyReference: keyring.activeKeyId,
      },
    });
    const repository = new repositoryModule.EnvironmentVariablesRepository(
      prisma,
      database.$replica,
      encryption
    );
    expect(
      await repository.create(f.project.id, {
        override: true,
        environmentIds: [f.prod.id],
        variables: [{ key: "ENROLLS_THE_POLICY", value: "x" }],
      })
    ).toEqual({ success: true });

    const rival = new Client({ connectionString: container.url });
    await rival.connect();
    try {
      await rival.query("BEGIN");
      const { rowCount } = await rival.query(
        `SELECT 1 FROM "EnvironmentEncryptionPolicy" WHERE "environmentId" = $1 AND "activeKeyId" IS NOT NULL FOR UPDATE`,
        [f.prod.id]
      );
      expect(rowCount).toBe(1);
      const {
        rows: [{ pid }],
      } = await rival.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const imported = repository.create(f.project.id, {
        override: true,
        environmentIds: [f.prod.id],
        variables: [{ key: "CREATED_MEANWHILE", value: "from-build" }],
        fromBuild: true,
      });
      await untilBlockedBy(pid, "the import never waited on the policy");
      const variableId = uniqueId("var");
      await rival.query(
        `INSERT INTO "EnvironmentVariable" (id, "friendlyId", key, "projectId", "updatedAt") VALUES ($1, $2, 'CREATED_MEANWHILE', $3, now())`,
        [variableId, uniqueId("envvar"), f.project.id]
      );
      await rival.query(
        `INSERT INTO "EnvironmentVariableValue" (id, "variableId", "environmentId", "availableInRuns", "availableInBuilds", "updatedAt") VALUES ($1, $2, $3, true, false, now())`,
        [uniqueId("value"), variableId, f.prod.id]
      );
      await rival.query("COMMIT");

      expect(await imported).toEqual({
        success: true,
        skippedKeys: ["CREATED_MEANWHILE"],
        writtenKeys: [],
      });
      expect(await f.stored(f.prod.id, "CREATED_MEANWHILE")).toMatchObject({
        version: 1,
        availableInBuilds: false,
      });
      expect(
        await prisma.secretStore.count({ where: { key: { contains: "CREATED_MEANWHILE" } } })
      ).toBe(0);
    } finally {
      await rival.end();
    }
  });
});

describe("the syncSkippedEnvVars migration", () => {
  // Catches: a default that rewrites the deployments table, existing rows left without a list,
  // a lock_timeout left set for later migrations, or a second run failing.
  it("adds an empty list to existing deployments without rewriting the table", async () => {
    const f = await setup();
    const existing = await f.deployment(f.prod.id);
    const migration = await readFile(
      new URL(
        "../../../internal-packages/database/prisma/migrations/20261130200000_add_worker_deployment_sync_skipped_env_vars/migration.sql",
        import.meta.url
      ),
      "utf8"
    );
    const client = new Client({ connectionString: container.url });
    await client.connect();
    try {
      await client.query(`ALTER TABLE "WorkerDeployment" DROP COLUMN "syncSkippedEnvVars"`);
      const relfilenode = async () =>
        (
          await client.query(
            `SELECT relfilenode FROM pg_class WHERE oid = '"WorkerDeployment"'::regclass`
          )
        ).rows[0].relfilenode;
      const before = await relfilenode();

      for (const sql of [migration, migration]) {
        await client.query(sql);
        expect((await client.query("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
      }

      expect(await relfilenode()).toBe(before);
      expect(await f.skippedOn(existing.id)).toEqual([]);
    } finally {
      await client.query(migration);
      await client.end();
    }
  });
});
