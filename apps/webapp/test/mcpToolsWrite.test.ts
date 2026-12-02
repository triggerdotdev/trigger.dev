import { markReadReplicaClient } from "@internal/run-store";
import { postgresTest } from "@internal/testcontainers";
import plugin, { signUserActorToken } from "@trigger.dev/rbac";
import type { PrismaClient } from "@trigger.dev/database";
import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

const SECRET = "test-user-actor-secret";

vi.setConfig({ testTimeout: 60_000 });

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused",
    DIRECT_URL: "postgresql://unused:unused@localhost:5432/unused",
    MAGIC_LINK_SECRET: "magic-link-secret-for-tests",
    SESSION_SECRET: "test-user-actor-secret",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
});

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as Record<string | symbol, unknown>,
  rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
}));

vi.mock("~/mcp/confirm/storeInstance.server", () => import("./helpers/mcpConfirm"));
vi.mock("~/db.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get sqlDatabaseSchema() {
    return testSqlDatabaseSchema;
  },
  $replica: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
  prisma: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
}));
vi.mock("~/services/rbac.server", () => ({
  rbac: new Proxy(
    {},
    {
      get:
        (_, prop: string) =>
        (...args: unknown[]) =>
          mocks.rbac[prop](...args),
    }
  ),
}));

import type { McpToolDefinition } from "~/mcp/registry.server";
import {
  approveAll,
  expectPending,
  getMcpConfirmationStore,
  pending,
  resetConfirmations,
} from "./helpers/mcpConfirm";
import type { McpIdentity } from "~/mcp/types";
import { mcpResource } from "~/services/oauth/metadata.server";
import { orgsWriteTools } from "~/mcp/tools/orgsWrite.server";
import { createRunsWriteTools } from "~/mcp/tools/runsWrite.server";
import { createTasksWriteTools } from "~/mcp/tools/tasksWrite.server";
import { sanitizeTriggerSource } from "~/utils/triggerSource";
import { OutOfEntitlementError } from "~/v3/outOfEntitlementError.server";
import { QueueSizeLimitExceededError, ServiceValidationError } from "~/v3/services/common.server";
import { TriggerTaskInput } from "~/mcp/tools/schemas/write";
import { TriggerTaskInput as CliTriggerTaskInput } from "../../../packages/cli-v3/src/mcp/schemas";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

function tool(tools: McpToolDefinition[], name: string) {
  return tools.find((t) => t.name === name)!.handler;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  return result.content.map((c) => c.text).join("\n");
}

async function currentWorker(
  prisma: PrismaClient,
  scope: { projectId: string; environmentId: string }
) {
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: uniqueId("worker"),
      contentHash: "hash",
      projectId: scope.projectId,
      runtimeEnvironmentId: scope.environmentId,
      version: "20250101.1",
      metadata: {},
    },
  });
  await prisma.backgroundWorkerTask.create({
    data: {
      friendlyId: uniqueId("task"),
      slug: "my-task",
      filePath: "src/trigger/my-task.ts",
      workerId: worker.id,
      projectId: scope.projectId,
      runtimeEnvironmentId: scope.environmentId,
    },
  });
  const deployment = await prisma.workerDeployment.create({
    data: {
      friendlyId: uniqueId("deployment"),
      contentHash: "hash",
      shortCode: uniqueId("sc"),
      version: worker.version,
      status: "DEPLOYED",
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      workerId: worker.id,
    },
  });
  await prisma.workerDeploymentPromotion.create({
    data: { label: "current", deploymentId: deployment.id, environmentId: scope.environmentId },
  });
}

async function seed(prisma: PrismaClient) {
  mocks.db = prisma as unknown as Record<string | symbol, unknown>;
  markReadReplicaClient(prisma);
  mocks.rbac = plugin.create(
    { primary: prisma, replica: prisma },
    { forceFallback: true, userActorSecret: SECRET }
  ) as any;
  resetConfirmations({ autoApprove: true });

  const a = await createTestOrgProjectWithMember(prisma);
  const b = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: a.project.id,
    organizationId: a.organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  await currentWorker(prisma, { projectId: a.project.id, environmentId: environment.id });
  await createRuntimeEnvironment(prisma, {
    projectId: b.project.id,
    organizationId: b.organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });

  const runIn = (runtimeEnvironmentId: string) =>
    prisma.taskRun.create({
      data: {
        friendlyId: `run_${uniqueId("r").replace(/\W/g, "")}`,
        taskIdentifier: "my-task",
        payload: "{}",
        payloadType: "application/json",
        traceId: uniqueId("trace"),
        spanId: uniqueId("span"),
        queue: "task/my-task",
        runtimeEnvironmentId,
        environmentType: "PRODUCTION",
        projectId: a.project.id,
        organizationId: a.organization.id,
        status: "EXECUTING",
      },
    });
  const run = await runIn(environment.id);

  const pat = `tr_pat_${uniqueId("tok")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      id: "pat_src",
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId: a.user.id,
    },
  });
  const identity: McpIdentity = { kind: "pat", userId: a.user.id, tokenId: token.id };
  const request = new Request("https://api.trigger.dev/mcp", {
    headers: { Authorization: `Bearer ${pat}` },
  });
  const scope = { projectRef: a.project.externalRef, environment: "prod" };

  return { a, b, environment, run, runIn, identity, request, scope };
}

describe("mcp write tools", () => {
  // Catches: a client claiming the hosted server's source through the header.
  it.each([
    ["mcp", "mcp"],
    ["mcp-remote", undefined],
  ])("trigger source header %s is read as %s", (header, expected) => {
    expect(sanitizeTriggerSource(header)).toBe(expected);
  });

  postgresTest("cancel_run cancels through the service and reports the run", async ({ prisma }) => {
    const { environment, run, identity, request, scope } = await seed(prisma);
    const cancelRun = vi.fn(async (_env: unknown, runId: string) => {
      await prisma.taskRun.update({ where: { friendlyId: runId }, data: { status: "CANCELED" } });
      return "canceled" as const;
    });

    const text = textOf(
      await tool(createRunsWriteTools({ cancelRun }), "cancel_run")(
        { ...scope, runId: run.friendlyId },
        identity,
        request
      )
    );

    expect(cancelRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: environment.id }),
      run.friendlyId
    );
    expect(text).toContain(`Run ${run.friendlyId} canceled.`);
    expect(text).toContain("Status: canceled");
    expect(text).toMatch(/Task: <untrusted-data source="run-task"[^>]*>my-task<\/untrusted-data/);
  });

  // Catches: replay_run passing the local CLI source (mcp) instead of mcp-remote to the replay function.
  postgresTest(
    "replay_run replays through the service and reports the new run",
    async ({ prisma }) => {
      const { run, identity, request, scope } = await seed(prisma);
      const replayRun = vi.fn(async () => ({ id: "run_replayed" }));

      const text = textOf(
        await tool(createRunsWriteTools({ replayRun }), "replay_run")(
          { ...scope, runId: run.friendlyId, tags: ["a"] },
          identity,
          request
        )
      );

      expect(replayRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: run.id }),
        expect.objectContaining({ tags: ["a"] }),
        "mcp-remote"
      );
      expect(text).toContain(`Run ${run.friendlyId} replayed as run_replayed.`);
    }
  );

  postgresTest(
    "replay_run names what is known when the service creates no replay",
    async ({ prisma }) => {
      const { run, identity, request, scope } = await seed(prisma);

      const result = await tool(
        createRunsWriteTools({ replayRun: async () => null }),
        "replay_run"
      )({ ...scope, runId: run.friendlyId }, identity, request);

      const text = textOf(result);
      expect(result.isError).toBe(true);
      expect(text).toContain(`Run ${run.friendlyId} was found, but no replay was created`);
      expect(text).toContain("plan or billing state");
      expect(text).not.toContain("list_runs");
    }
  );

  // Catches: dropping the per-task trigger check, so write:runs alone could replay.
  postgresTest("replay_run requires trigger permission on the run's task", async ({ prisma }) => {
    const { a, run, scope } = await seed(prisma);
    const replayRun = vi.fn(async () => ({ id: "run_replayed" }));
    const replay = tool(createRunsWriteTools({ replayRun }), "replay_run");

    const call = async (cap: string[]) => {
      const token = await signUserActorToken(SECRET, {
        userId: a.user.id,
        client: "mcp",
        pat: "pat_src",
        cap,
        audience: mcpResource(),
      });
      const identity: McpIdentity = {
        kind: "uat",
        userId: a.user.id,
        sourceTokenId: "pat_src",
        cap,
      };
      const request = new Request("https://api.trigger.dev/mcp", {
        headers: { Authorization: `Bearer ${token}` },
      });
      return replay({ ...scope, runId: run.friendlyId }, identity, request);
    };

    const denied = await call(["write:runs"]);
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("permission to trigger the my-task task");
    expect(replayRun).not.toHaveBeenCalled();

    expect(textOf(await call(["write:runs", "trigger:tasks"]))).toContain(
      "replayed as run_replayed"
    );
    expect(replayRun).toHaveBeenCalledTimes(1);
  });

  // Catches: a write running before approval, or an approval unlocking different args.
  postgresTest("cancel_run waits for approval of the exact call", async ({ prisma }) => {
    const { run, runIn, environment, identity, request, scope } = await seed(prisma);
    const other = await runIn(environment.id);
    resetConfirmations({ autoApprove: false });
    const cancelRun = vi.fn(async () => "canceled" as const);
    const cancel = tool(createRunsWriteTools({ cancelRun }), "cancel_run");
    const args = { ...scope, runId: run.friendlyId };

    const id = await expectPending(cancel(args, identity, request));
    expect(cancelRun).not.toHaveBeenCalled();
    expect(await getMcpConfirmationStore().approve(id, identity.userId)).toBe(true);

    await expectPending(cancel({ ...args, runId: other.friendlyId }, identity, request));
    expect((await cancel(args, identity, request)).isError).toBeUndefined();
    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(pending()).toHaveLength(1);
  });

  postgresTest(
    "cancel_run points to the environment of a run before asking for approval",
    async ({ prisma }) => {
      const { a, runIn, identity, request, scope } = await seed(prisma);
      const staging = await createRuntimeEnvironment(prisma, {
        projectId: a.project.id,
        organizationId: a.organization.id,
        type: "STAGING",
        slug: "stg",
      });
      const run = await runIn(staging.id);
      resetConfirmations({ autoApprove: false });
      const cancelRun = vi.fn(async () => "canceled" as const);

      const result = await tool(createRunsWriteTools({ cancelRun }), "cancel_run")(
        { ...scope, runId: run.friendlyId },
        identity,
        request
      );

      const fallback = mocks.rbac;
      mocks.rbac = {
        authenticatePat: async (...args: unknown[]) => {
          const found = await fallback.authenticatePat(...args);
          return {
            ...found,
            ability: {
              can: (action: string, resource: { envType?: string } | Array<{ envType?: string }>) =>
                !(action === "write" && [resource].flat().some((r) => r.envType === "STAGING")) &&
                found.ability.can(action, resource),
            },
          };
        },
      };
      const readOnlyInStaging = await tool(createRunsWriteTools({ cancelRun }), "cancel_run")(
        { ...scope, runId: run.friendlyId },
        identity,
        request
      );
      mocks.rbac = fallback;

      expect(textOf(result)).toBe(
        `Run ${run.friendlyId} is not in the prod environment. It is in the staging environment of this project. Call cancel_run again with environment: staging. Nothing changed.`
      );
      expect(textOf(readOnlyInStaging)).toBe(
        `Run ${run.friendlyId} was not found in the prod environment. Use list_runs to find it. It may be in another environment: pass environment (list them with list_environments). Nothing changed.`
      );
      expect(pending()).toEqual([]);
      expect(cancelRun).not.toHaveBeenCalled();
    }
  );

  postgresTest(
    "cancel_run without an environment confirms and cancels in the run's environment",
    async ({ prisma }) => {
      const { a, runIn, identity, request } = await seed(prisma);
      const staging = await createRuntimeEnvironment(prisma, {
        projectId: a.project.id,
        organizationId: a.organization.id,
        type: "STAGING",
        slug: "stg",
      });
      const run = await runIn(staging.id);
      resetConfirmations({ autoApprove: false });
      const canceledIn: string[] = [];
      const cancelRun = vi.fn(async (environment: { id: string }) => {
        canceledIn.push(environment.id);
        return "canceled" as const;
      });
      const cancel = tool(createRunsWriteTools({ cancelRun }), "cancel_run");
      const omitted = { projectRef: a.project.externalRef, runId: run.friendlyId };

      const first = await expectPending(cancel(omitted, identity, request));
      const record = await getMcpConfirmationStore().get(first, identity.userId);
      await getMcpConfirmationStore().approve(first, identity.userId);
      const retried = textOf(await cancel(omitted, identity, request));
      const second = await expectPending(cancel(omitted, identity, request));
      await getMcpConfirmationStore().approve(second, identity.userId);
      const explicit = await cancel({ ...omitted, environment: "staging" }, identity, request);

      expect({
        preview: record?.preview.includes('"environment":"staging"'),
        target: record?.subject?.environmentId,
        retried: retried.split("\n")[0],
        explicitError: explicit.isError,
        canceledIn,
        pending: pending(),
      }).toEqual({
        preview: true,
        target: staging.id,
        retried: "Environment: staging (found from the run ID)",
        explicitError: undefined,
        canceledIn: [staging.id, staging.id],
        pending: [],
      });
    }
  );

  postgresTest(
    "cancel_run with only a run ID confirms and cancels in the run's project and environment",
    async ({ prisma }) => {
      const { a, runIn, identity, request } = await seed(prisma);
      await prisma.project.update({ where: { id: a.project.id }, data: { version: "V3" } });
      const staging = await createRuntimeEnvironment(prisma, {
        projectId: a.project.id,
        organizationId: a.organization.id,
        type: "STAGING",
        slug: "stg",
      });
      const run = await runIn(staging.id);
      resetConfirmations({ autoApprove: false });
      const canceledIn: string[] = [];
      const cancelRun = vi.fn(async (environment: { id: string }) => {
        canceledIn.push(environment.id);
        return "canceled" as const;
      });
      const cancel = tool(createRunsWriteTools({ cancelRun }), "cancel_run");
      const onlyRunId = { runId: run.friendlyId };

      const first = await expectPending(cancel(onlyRunId, identity, request));
      const record = await getMcpConfirmationStore().get(first, identity.userId);
      await getMcpConfirmationStore().approve(first, identity.userId);
      const retried = textOf(await cancel(onlyRunId, identity, request));
      const second = await expectPending(cancel(onlyRunId, identity, request));
      await getMcpConfirmationStore().approve(second, identity.userId);
      const explicit = await cancel(
        { ...onlyRunId, projectRef: a.project.externalRef, environment: "staging" },
        identity,
        request
      );

      const cap = ["write:runs", "read:projects"];
      const token = await signUserActorToken(SECRET, {
        userId: a.user.id,
        client: "mcp",
        pat: "pat_src",
        cap,
        audience: mcpResource(),
      });
      resetConfirmations({ autoApprove: false, confirmationMode: async () => "skip" });
      const skipped = textOf(
        await cancel(
          onlyRunId,
          { kind: "uat", userId: a.user.id, sourceTokenId: "pat_src", cap },
          new Request("https://api.trigger.dev/mcp", {
            headers: { Authorization: `Bearer ${token}` },
          })
        )
      );

      expect({
        preview: [
          record?.preview.includes(`"projectRef":"${a.project.externalRef}"`),
          record?.preview.includes('"environment":"staging"'),
        ],
        target: record?.subject?.environmentId,
        retried: retried.split("\n")[0],
        explicitError: explicit.isError,
        skipped: skipped.split("\n")[0],
        canceledIn,
      }).toEqual({
        preview: [true, true],
        target: staging.id,
        retried: expect.stringMatching(
          new RegExp(
            `^Project: .+ \\(${a.project.externalRef}\\) · Environment: staging \\(found from the run ID\\)$`
          )
        ),
        explicitError: undefined,
        skipped: expect.stringMatching(
          /^Project: .+ · Environment: staging \(found from the run ID\)$/
        ),
        canceledIn: [staging.id, staging.id, staging.id],
      });
    }
  );

  postgresTest("cancel_run denies a project the user is not a member of", async ({ prisma }) => {
    const { b, run, identity, request, scope } = await seed(prisma);
    const cancelRun = vi.fn();

    const result = await tool(createRunsWriteTools({ cancelRun }), "cancel_run")(
      { ...scope, projectRef: b.project.externalRef, runId: run.friendlyId },
      identity,
      request
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Project ${b.project.externalRef} was not found among the projects you can use. Call list_projects to find the project, then call cancel_run again.`
    );
    expect(cancelRun).not.toHaveBeenCalled();
  });

  postgresTest(
    "create_project_in_org rejects an org the user is not a member of",
    async ({ prisma }) => {
      const { b, identity, request } = await seed(prisma);
      const before = await prisma.project.count();

      const result = await tool(orgsWriteTools, "create_project_in_org")(
        { orgParam: b.organization.slug, name: "intruder" },
        identity,
        request
      );

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Organization not found");
      expect(await prisma.project.count()).toBe(before);
    }
  );

  postgresTest(
    "create_project_in_org checks the target organization's MCP access first",
    async ({ prisma }) => {
      const { a, identity, request } = await seed(prisma);
      resetConfirmations({ autoApprove: false });
      await prisma.organization.update({
        where: { id: a.organization.id },
        data: { isActivated: true },
      });
      const create = (name: string, orgParam = a.organization.slug) =>
        tool(orgsWriteTools, "create_project_in_org")({ orgParam, name }, identity, request);
      const projects = () => prisma.project.count({ where: { organizationId: a.organization.id } });
      const before = await projects();

      await prisma.mcpOrganizationPolicy.create({
        data: { organizationId: a.organization.id, allowMcp: false },
      });
      const refused = await create("refused");
      const refusedById = await create("refused", a.organization.id);
      const afterRefused = { pending: pending().length, projects: await projects() };

      await prisma.mcpOrganizationPolicy.update({
        where: { organizationId: a.organization.id },
        data: { allowMcp: true },
      });
      await expectPending(create("allowed"));
      await approveAll();
      const created = await create("allowed");

      expect({
        refused: [refused, refusedById].every(
          (r) => r.isError && textOf(r).includes("does not allow MCP access")
        ),
        afterRefused,
        created: created.isError,
        projects: await projects(),
      }).toEqual({
        refused: true,
        afterRefused: { pending: 0, projects: before },
        created: undefined,
        projects: before + 1,
      });
    }
  );

  // Catches: a user-actor token creating a project without write:projects in its cap.
  postgresTest(
    "create_project_in_org needs write:projects for a user-actor token",
    async ({ prisma }) => {
      const { a, identity, request } = await seed(prisma);
      const create = tool(orgsWriteTools, "create_project_in_org");
      const asUat = async (cap: string[], name: string) => {
        const token = await signUserActorToken(SECRET, {
          userId: a.user.id,
          client: "mcp",
          pat: "pat_src",
          cap,
          audience: mcpResource(),
        });
        const uat: McpIdentity = {
          kind: "uat",
          userId: a.user.id,
          sourceTokenId: "pat_src",
          cap,
        };
        const request = new Request("https://api.trigger.dev/mcp", {
          headers: { Authorization: `Bearer ${token}` },
        });
        return create({ orgParam: a.organization.slug, name }, uat, request);
      };
      await prisma.organization.update({
        where: { id: a.organization.id },
        data: { isActivated: true },
      });
      const projects = () => prisma.project.count({ where: { organizationId: a.organization.id } });
      const before = await projects();

      const denied = await asUat(["read:all"], "capped");
      expect(textOf(denied)).toBe("Insufficient scope: this tool requires write:projects");
      expect(await projects()).toBe(before);

      const allowed = await asUat(["write:projects"], "capped-ok");
      expect(textOf(allowed)).toContain("Project created successfully: capped-ok");
      expect(await projects()).toBe(before + 1);

      const created = await create(
        { orgParam: a.organization.slug, name: "member" },
        identity,
        request
      );
      expect(textOf(created)).toContain("Project created successfully: member");
      expect(await projects()).toBe(before + 2);
    }
  );

  // Catches: trigger_task passing the local CLI source (mcp) instead of mcp-remote to the trigger function.
  postgresTest(
    "trigger_task parses a JSON-string payload and returns the run",
    async ({ prisma }) => {
      const { environment, identity, request, scope } = await seed(prisma);
      const triggerTask = vi.fn(async () => ({ id: "run_new" }));

      const text = textOf(
        await tool(createTasksWriteTools({ triggerTask }), "trigger_task")(
          { ...scope, taskId: "my-task", payload: '{"email":"a@b.c"}' },
          identity,
          request
        )
      );

      expect(triggerTask).toHaveBeenCalledWith(
        "my-task",
        expect.objectContaining({ id: environment.id }),
        expect.objectContaining({ payload: { email: "a@b.c" } }),
        "mcp-remote"
      );
      expect(text).toContain("Triggered my-task: run run_new created.");
    }
  );

  // Catches: dropping the per-task trigger check, so any trigger:tasks:<other> cap could trigger.
  postgresTest("trigger_task requires trigger permission on that task", async ({ prisma }) => {
    const { a, scope } = await seed(prisma);
    const triggerTask = vi.fn(async () => ({ id: "run_new" }));
    const trigger = tool(createTasksWriteTools({ triggerTask }), "trigger_task");

    const call = async (cap: string[]) => {
      const token = await signUserActorToken(SECRET, {
        userId: a.user.id,
        client: "mcp",
        pat: "pat_src",
        cap,
        audience: mcpResource(),
      });
      const identity: McpIdentity = {
        kind: "uat",
        userId: a.user.id,
        sourceTokenId: "pat_src",
        cap,
      };
      const request = new Request("https://api.trigger.dev/mcp", {
        headers: { Authorization: `Bearer ${token}` },
      });
      return trigger({ ...scope, taskId: "my-task", payload: {} }, identity, request);
    };

    const denied = await call(["trigger:tasks:other"]);
    expect(denied.isError).toBe(true);
    expect(triggerTask).not.toHaveBeenCalled();

    expect(textOf(await call(["trigger:tasks"]))).toContain("run run_new created.");
    expect(triggerTask).toHaveBeenCalledTimes(1);
  });

  // Catches: dropping the resource id from the gate, so a per-task grant never matches.
  postgresTest(
    "trigger_task passes the gate with a cap scoped to that task id",
    async ({ prisma }) => {
      const { a, scope } = await seed(prisma);
      const triggerTask = vi.fn(async () => ({ id: "run_new" }));
      const trigger = tool(createTasksWriteTools({ triggerTask }), "trigger_task");
      const cap = ["trigger:tasks:my-task"];
      const token = await signUserActorToken(SECRET, {
        userId: a.user.id,
        client: "mcp",
        pat: "pat_src",
        audience: mcpResource(),
        cap,
      });
      const identity: McpIdentity = {
        kind: "uat",
        userId: a.user.id,
        sourceTokenId: "pat_src",
        cap,
      };
      const request = new Request("https://api.trigger.dev/mcp", {
        headers: { Authorization: `Bearer ${token}` },
      });

      const allowed = await trigger(
        { ...scope, taskId: "my-task", payload: {} },
        identity,
        request
      );
      expect(textOf(allowed)).toContain("run run_new created.");

      const denied = await trigger(
        { ...scope, taskId: "other-task", payload: {} },
        identity,
        request
      );
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).toBe("Insufficient scope: this tool requires trigger:tasks");
      expect(triggerTask).toHaveBeenCalledTimes(1);
    }
  );

  // Catches: a new option missing from the preview, an unstable key order, or the options not reaching the trigger.
  postgresTest(
    "trigger_task shows the new options in full in the preview and passes them on",
    async ({ prisma }) => {
      const { identity, request, scope } = await seed(prisma);
      resetConfirmations({ autoApprove: false });
      const bodies: unknown[] = [];
      const trigger = tool(
        createTasksWriteTools({
          triggerTask: async (_taskId, _env, body) => {
            bodies.push(body.options);
            return { id: "run_new" };
          },
        }),
        "trigger_task"
      );
      const options = {
        priority: 30,
        metadata: { user: { name: "Ada", id: 7 } },
        lockToVersion: "20250101.1",
        debounce: { key: "u7", delay: "5s" },
        concurrencyKey: "u7",
      };
      const payload = {
        amount: `${String.fromCodePoint(0x202e)}0001${String.fromCodePoint(0x202c)}`,
      };
      const args = { ...scope, taskId: "my-task", payload, options };

      await expectPending(trigger(args, identity, request));

      expect(pending()[0]!.preview).toBe(
        'trigger_task {"environment":"prod","options":{"concurrencyKey":"u7","debounce":{"delay":"5s","key":"u7"},"lockToVersion":"20250101.1","metadata":{"user":{"id":7,"name":"Ada"}},"priority":30},"payload":{"amount":"\\u202e0001\\u202c"},"projectRef":"' +
          scope.projectRef +
          '","taskId":"my-task"}'
      );
      expect(bodies).toEqual([]);

      await approveAll();
      expect(textOf(await trigger(args, identity, request))).toContain("run run_new created.");
      expect(bodies).toEqual([options]);
    }
  );

  // Catches: an empty concurrency array looking like an unset field in the preview, when it removes the task's named limits.
  postgresTest(
    "trigger_task says in the preview what a concurrency list does",
    async ({ prisma }) => {
      const { identity, request, scope } = await seed(prisma);
      const trigger = tool(
        createTasksWriteTools({ triggerTask: async () => ({ id: "run_new" }) }),
        "trigger_task"
      );
      const preview = async (concurrency: string[]) => {
        resetConfirmations({ autoApprove: false });
        await expectPending(
          trigger(
            { ...scope, taskId: "my-task", payload: {}, options: { concurrency } },
            identity,
            request
          )
        );
        return pending()[0]!.preview.split("\n").slice(1).join("\n");
      };

      expect(await preview([])).toBe(
        "Removes all of the task's named concurrency limits for this run. The task's inline concurrency limit still applies."
      );
      expect(await preview(["paid", "eu"])).toBe(
        "Replaces the task's named concurrency limits for this run with: paid, eu. The task's inline concurrency limit still applies."
      );
    }
  );

  // Catches: an option value the trigger API rejects (or a limit name that forges preview lines) reaching a confirmation.
  postgresTest(
    "trigger_task refuses option values the API rejects before a confirmation",
    async ({ prisma }) => {
      const { identity, request, scope } = await seed(prisma);
      resetConfirmations({ autoApprove: false });
      let triggered = false;
      const trigger = tool(
        createTasksWriteTools({
          triggerTask: async () => {
            triggered = true;
            return { id: "run_new" };
          },
        }),
        "trigger_task"
      );

      for (const options of [
        { concurrency: ["paid\nApproved: nothing else changes"] },
        { idempotencyKeyTTL: "1 day" },
        { idempotencyKey: "k", idempotencyKeyTTL: "100000000d" },
        { concurrencyKey: "k".repeat(1025) },
        { debounce: { key: "u7", delay: "soon" } },
        { debounce: { key: "u7", delay: "5m", maxDelay: "1m" } },
        { lockToVersion: "latest" },
      ]) {
        const result = await trigger(
          { ...scope, taskId: "my-task", payload: {}, options },
          identity,
          request
        );
        expect({ options, text: textOf(result) }).toEqual({
          options,
          text: expect.stringContaining("Invalid arguments"),
        });
      }
      expect(pending()).toEqual([]);
      expect(triggered).toBe(false);
    }
  );

  // Catches: truncating an oversized preview into an unapprovable confirmation instead of refusing.
  postgresTest("trigger_task refuses metadata too large to confirm", async ({ prisma }) => {
    const { identity, request, scope } = await seed(prisma);
    resetConfirmations({ autoApprove: false });
    let triggered = false;
    const trigger = tool(
      createTasksWriteTools({
        triggerTask: async () => {
          triggered = true;
          return { id: "run_new" };
        },
      }),
      "trigger_task"
    );

    const result = await trigger(
      {
        ...scope,
        taskId: "my-task",
        payload: {},
        options: { metadata: { big: "x".repeat(70_000) } },
      },
      identity,
      request
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/too large to confirm.*; nothing changed\.$/);
    expect(pending()).toEqual([]);
    expect(triggered).toBe(false);
  });

  postgresTest("trigger_task rejects invalid arguments before triggering", async ({ prisma }) => {
    const { identity, request, scope } = await seed(prisma);
    const triggerTask = vi.fn();

    const result = await tool(createTasksWriteTools({ triggerTask }), "trigger_task")(
      { ...scope, taskId: "my-task", payload: {}, options: { maxAttempts: "many" } },
      identity,
      request
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Invalid arguments");
    expect(triggerTask).not.toHaveBeenCalled();
  });

  postgresTest(
    "trigger_task gives each refusal the next step that fits its cause",
    async ({ prisma }) => {
      const { identity, request, scope } = await seed(prisma);
      const failures: Array<[Error, RegExp, RegExp, Record<string, unknown>]> = [
        [
          new OutOfEntitlementError(),
          /plan or billing state\. Nothing was triggered.*dashboard/,
          /argument|trigger_task/,
          {},
        ],
        [
          new QueueSizeLimitExceededError("queue full", 10),
          /queue.*is full.*Nothing was triggered.*drained/,
          /argument/,
          {},
        ],
        [
          new ServiceValidationError("bad delay"),
          /refused.*Nothing was triggered.*names an argument/,
          /plan or billing/,
          {},
        ],
        [
          new ServiceValidationError("busy", 503),
          /right now.*This call did not trigger a run\. Call trigger_task again later/,
          /Nothing was triggered|idempotency/,
          {},
        ],
        [
          new ServiceValidationError("busy", 503),
          /This call did not trigger a run\. A run with this idempotency key may already exist; while the key is still active.*same idempotency key returns that run/,
          /Nothing was triggered/,
          { idempotencyKey: "k1" },
        ],
      ];

      for (const [error, expected, unexpected, options] of failures) {
        const text = textOf(
          await tool(
            createTasksWriteTools({
              triggerTask: async () => {
                throw error;
              },
            }),
            "trigger_task"
          )({ ...scope, taskId: "my-task", payload: {}, options }, identity, request)
        );
        expect(text, error.name).toMatch(expected);
        expect(text, error.name).not.toMatch(unexpected);
      }
    }
  );
});

describe("trigger_task options match the trigger API", () => {
  const accepts = (schema: typeof TriggerTaskInput, options: Record<string, unknown>) =>
    schema.safeParse({ projectRef: "proj_x", taskId: "t", payload: {}, options }).success;
  const toolAccepts = (options: Record<string, unknown>) => accepts(TriggerTaskInput, options);

  // Catches: either copy accepting an idempotency key ttl whose expiry the database cannot store
  // (after 9999-12-31), or refusing one it can. "Now" is 2026-01-15.
  it.each([
    ["0s", true],
    ["1m", true],
    ["30d", true],
    ["251633865599s", true],
    ["2900000d", true],
    ["251633865600s", false],
    ["2930000d", false],
    ["999999999h", false],
    ["1234567890d", false],
    ["1 day", false],
    ["1.5h", false],
    ["1x", false],
    ["h", false],
    ["1h ", false],
  ])("accepts idempotencyKeyTTL %j: %s", (ttl, storable) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 15) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect({
      remote: accepts(TriggerTaskInput, { idempotencyKeyTTL: ttl }),
      cli: accepts(CliTriggerTaskInput as typeof TriggerTaskInput, { idempotencyKeyTTL: ttl }),
    }).toEqual({ remote: storable, cli: storable });
  });

  // Catches: the cap on a plain concurrency key, which ends up in queue key names, moving or going away.
  it("accepts a plain concurrency key of up to 1024 characters", () => {
    expect({
      at: toolAccepts({ concurrencyKey: "k".repeat(1024) }),
      over: toolAccepts({ concurrencyKey: "k".repeat(1025) }),
    }).toEqual({ at: true, over: false });
  });
});
