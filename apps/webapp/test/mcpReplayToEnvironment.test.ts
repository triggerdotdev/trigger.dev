import { postgresTest } from "@internal/testcontainers";
import plugin, { signUserActorToken } from "@trigger.dev/rbac";
import type {
  PrismaClient,
  RuntimeEnvironment,
  WorkerDeploymentStatus,
} from "@trigger.dev/database";
import { BUFFER_ENVELOPE_PACKET_TYPE } from "@trigger.dev/core/v3";
import { createHash } from "node:crypto";
import { describe, expect, onTestFinished, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

const SECRET = "test-user-actor-secret";

vi.setConfig({ testTimeout: 60_000 });

await vi.hoisted(async () => {
  const { pointAllRedisAt } = await import("./helpers/redisEnv");
  pointAllRedisAt("127.0.0.1", 1);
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
  replica: undefined as Record<string | symbol, unknown> | undefined,
  rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
}));

vi.mock("~/mcp/confirm/storeInstance.server", () => import("./helpers/mcpConfirm"));
vi.mock("~/db.server", () => ({
  get sqlDatabaseSchema() {
    return testSqlDatabaseSchema;
  },
  $replica: new Proxy({}, { get: (_, prop) => (mocks.replica ?? mocks.db)[prop] }),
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

import { createReplayToEnvironmentTools } from "~/mcp/tools/runsReplayToEnvironment.server";
import type { McpIdentity } from "~/mcp/types";
import { mcpResource } from "~/services/oauth/metadata.server";
import { approveAll, expectPending, pending, resetConfirmations } from "./helpers/mcpConfirm";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

const TASK = "my-task";
const STALE =
  "What this change would do has changed since it was approved. Call the tool again to get a new confirmation.";

type Result = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const textOf = (result: Result) => result.content.map((c) => c.text).join("\n");

async function patCaller(prisma: PrismaClient, userId: string) {
  const pat = `tr_pat_${uniqueId("tok")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId,
    },
  });
  const identity: McpIdentity = { kind: "pat", userId, tokenId: token.id };
  return { identity, request: bearer(pat), tokenId: token.id };
}

async function uatCaller(
  prisma: PrismaClient,
  userId: string,
  scope: { cap?: string[]; environmentId?: string } = {}
) {
  const { tokenId } = await patCaller(prisma, userId);
  const token = await signUserActorToken(SECRET, {
    userId,
    client: "mcp",
    pat: tokenId,
    audience: mcpResource(),
    ...scope,
  });
  const identity: McpIdentity = { kind: "uat", userId, sourceTokenId: tokenId, ...scope };
  return { identity, request: bearer(token) };
}

const bearer = (token: string) =>
  new Request("https://api.trigger.dev/mcp", { headers: { Authorization: `Bearer ${token}` } });

async function deploy(
  prisma: PrismaClient,
  environment: RuntimeEnvironment,
  slugs: string[],
  version = `20260101.${uniqueId("v")}`,
  status: WorkerDeploymentStatus = "DEPLOYED"
) {
  const suffix = uniqueId("w");
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${suffix}`,
      contentHash: `hash_${suffix}`,
      version,
      metadata: {},
      projectId: environment.projectId,
      runtimeEnvironmentId: environment.id,
    },
  });
  await prisma.backgroundWorkerTask.createMany({
    data: slugs.map((slug) => ({
      friendlyId: `task_${suffix}_${slug}`,
      slug,
      filePath: `src/trigger/${slug}.ts`,
      workerId: worker.id,
      projectId: environment.projectId,
      runtimeEnvironmentId: environment.id,
    })),
  });
  if (environment.type === "DEVELOPMENT") return version;

  const deployment = await prisma.workerDeployment.create({
    data: {
      friendlyId: `deployment_${suffix}`,
      shortCode: suffix,
      contentHash: `hash_${suffix}`,
      version,
      projectId: environment.projectId,
      environmentId: environment.id,
      status,
      workerId: worker.id,
    },
  });
  if (status !== "DEPLOYED") return version;
  await prisma.workerDeploymentPromotion.upsert({
    where: { environmentId_label: { environmentId: environment.id, label: "current" } },
    create: { label: "current", deploymentId: deployment.id, environmentId: environment.id },
    update: { deploymentId: deployment.id },
  });
  return version;
}

async function branch(prisma: PrismaClient, parent: RuntimeEnvironment, branchName: string) {
  const created = await createRuntimeEnvironment(prisma, {
    projectId: parent.projectId,
    organizationId: parent.organizationId,
    type: "PREVIEW",
  });
  return prisma.runtimeEnvironment.update({
    where: { id: created.id },
    data: { parentEnvironmentId: parent.id, branchName },
  });
}

async function createRun(
  prisma: PrismaClient,
  environment: RuntimeEnvironment,
  engine: "V1" | "V2" = "V2",
  window = false
) {
  return prisma.taskRun.create({
    data: {
      engine,
      friendlyId: uniqueId("run"),
      taskIdentifier: TASK,
      payload: window ? '{"items":[]}' : "{}",
      payloadType: window ? BUFFER_ENVELOPE_PACKET_TYPE : "application/json",
      traceId: uniqueId("trace"),
      spanId: uniqueId("span"),
      queue: `task/${TASK}`,
      runtimeEnvironmentId: environment.id,
      environmentType: environment.type,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
      status: "COMPLETED_SUCCESSFULLY",
    },
  });
}

async function seed(prisma: PrismaClient) {
  mocks.db = prisma as unknown as Record<string | symbol, unknown>;
  mocks.replica = undefined;
  mocks.rbac = plugin.create(
    { primary: prisma, replica: prisma },
    { forceFallback: true, userActorSecret: SECRET }
  ) as any;
  resetConfirmations({ autoApprove: false });

  const a = await createTestOrgProjectWithMember(prisma);
  const b = await createTestOrgProjectWithMember(prisma);
  const env = (type: RuntimeEnvironment["type"], slug: string, orgMemberId?: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: a.project.id,
      organizationId: a.organization.id,
      type,
      slug,
      orgMemberId,
    });
  const dev = await env("DEVELOPMENT", "dev", a.orgMember.id);
  const staging = await env("STAGING", "stg");
  const prod = await env("PRODUCTION", "prod");
  const preview = await env("PREVIEW", "preview");
  const featX = await branch(prisma, preview, "feat-x");
  const stagingVersion = await deploy(prisma, staging, [TASK]);
  await deploy(prisma, prod, [TASK]);
  const featXVersion = await deploy(prisma, featX, [TASK]);

  const otherPreview = await createRuntimeEnvironment(prisma, {
    projectId: b.project.id,
    organizationId: b.organization.id,
    type: "PREVIEW",
    slug: "preview",
  });
  await deploy(prisma, await branch(prisma, otherPreview, "feat-b"), [TASK]);

  const run = await createRun(prisma, dev);
  const caller = await patCaller(prisma, a.user.id);
  const calls: Array<{
    runId: string;
    environmentId?: string;
    version?: string;
    region?: string;
  }> = [];
  const replay = createReplayToEnvironmentTools({
    replayRun: async (taskRun, overrides) => {
      calls.push({
        runId: taskRun.id,
        environmentId: overrides.environmentId,
        version: overrides.version,
        region: overrides.region,
      });
      return { id: "run_replayed" };
    },
  })[0]!.handler;
  const args = (target: Record<string, unknown>) => ({
    projectRef: a.project.externalRef,
    environment: "dev",
    runId: run.friendlyId,
    ...target,
  });
  const call = (target: Record<string, unknown>) =>
    replay(args(target), caller.identity, caller.request);

  return {
    a,
    dev,
    staging,
    prod,
    preview,
    featX,
    stagingVersion,
    featXVersion,
    run,
    caller,
    calls,
    replay,
    args,
    call,
  };
}

type Resource = { type: string; id?: string; envType?: string };

/** Narrows the PAT's ability the way a role's rule does; roles live in the RBAC plugin. */
function withRole(denies: (action: string, resource: Resource) => boolean) {
  const real = mocks.rbac;
  mocks.rbac = {
    ...real,
    authenticatePat: async (...args: unknown[]) => {
      const result = await real.authenticatePat(...args);
      if (!result.ok) return result;
      const { ability } = result;
      return {
        ...result,
        ability: {
          ...ability,
          can: (action: string, resource: Resource) =>
            !denies(action, resource) && ability.can(action, resource),
        },
      };
    },
  };
}

describe("replay_run_to_environment", () => {
  postgresTest(
    "replays a dev run into staging, pinned to the approved version",
    async ({ prisma }) => {
      const { staging, stagingVersion, run, calls, call } = await seed(prisma);

      await expectPending(call({ targetEnvironment: "staging" }));
      await approveAll();
      const result = await call({ targetEnvironment: "staging" });

      expect(textOf(result)).toContain(
        `Run ${run.friendlyId} replayed into staging as run_replayed.`
      );
      expect(calls).toEqual([
        { runId: run.id, environmentId: staging.id, version: stagingVersion },
      ]);
    }
  );

  postgresTest(
    "finds the source environment from the run ID, never the target",
    async ({ prisma }) => {
      const { a, staging, prod, calls, replay, caller } = await seed(prisma);
      const run = await createRun(prisma, staging);
      const omitted = (target: Record<string, unknown>) =>
        replay(
          { projectRef: a.project.externalRef, runId: run.friendlyId, ...target },
          caller.identity,
          caller.request
        );

      const withoutTarget = textOf(await omitted({}));
      await expectPending(omitted({ targetEnvironment: "prod" }));
      await approveAll();
      const replayed = textOf(await omitted({ targetEnvironment: "prod" }));

      expect({
        withoutTarget: withoutTarget.includes("targetEnvironment"),
        replayed: replayed.split("\n")[0],
        calls: calls.map(({ runId, environmentId }) => ({ runId, environmentId })),
      }).toEqual({
        withoutTarget: true,
        replayed: "Environment: staging (found from the run ID)",
        calls: [{ runId: run.id, environmentId: prod.id }],
      });
    }
  );

  postgresTest("shows every override in the confirmation", async ({ prisma }) => {
    const { call } = await seed(prisma);

    await expectPending(
      call({
        targetEnvironment: "staging",
        payload: { order: 42, note: "a‮b", apiKey: "sk-live-1" },
        tags: ["x‮y"],
        maxAttempts: 2,
      })
    );

    const preview = pending()[0]!.preview;
    expect(preview).toContain('Payload: {"apiKey":"[hidden hmac:');
    expect(preview).toContain('"note":"a\\u202eb","order":42}');
    expect(preview).toContain('tags: ["x\\u202ey"]');
    expect(preview).toContain("maxAttempts: 2");
    expect(preview).not.toContain("‮");
    expect(preview).not.toContain("sk-live-1");
  });

  postgresTest("previews the queue the replay will use and a paused target", async ({ prisma }) => {
    const { a, staging, stagingVersion, call } = await seed(prisma);
    const queue = (name: string, version?: string) =>
      prisma.taskQueue.create({
        data: {
          friendlyId: uniqueId("queue"),
          name,
          projectId: a.project.id,
          runtimeEnvironmentId: staging.id,
          ...(version
            ? {
                workers: {
                  connect: {
                    projectId_runtimeEnvironmentId_version: {
                      projectId: a.project.id,
                      runtimeEnvironmentId: staging.id,
                      version,
                    },
                  },
                },
              }
            : {}),
        },
      });
    const taskDefault = await queue("task/default-q", stagingVersion);
    await queue("task/old-q");
    await prisma.backgroundWorkerTask.updateMany({
      where: { runtimeEnvironmentId: staging.id, slug: TASK },
      data: { queueId: taskDefault.id },
    });
    await prisma.runtimeEnvironment.update({ where: { id: staging.id }, data: { paused: true } });

    await expectPending(call({ targetEnvironment: "staging" }));
    const preview = pending()[0]!.preview;
    expect(preview).toContain('Queue: "task/default-q"');
    expect(preview).toContain("staging is paused; the run will queue.");

    expect(textOf(await call({ targetEnvironment: "staging", queue: "nope" }))).toContain(
      'Queue "nope" was not found in this environment'
    );
    expect(textOf(await call({ targetEnvironment: "staging", queue: "task/old-q" }))).toContain(
      `Queue "task/old-q" isn't in version ${stagingVersion} of staging. Pass queue.`
    );
  });

  postgresTest("replays into the caller's own dev on the latest dev worker", async ({ prisma }) => {
    const { dev, staging, calls, call } = await seed(prisma);
    await deploy(prisma, dev, [TASK]);
    const stagingRun = await createRun(prisma, staging);
    const target = {
      environment: "staging",
      runId: stagingRun.friendlyId,
      targetEnvironment: "dev",
    };

    await expectPending(call(target));
    expect(pending()[0]!.preview).toContain("Version: latest dev worker");
    await approveAll();
    await call(target);

    expect(calls).toEqual([{ runId: stagingRun.id, environmentId: dev.id, version: undefined }]);
  });

  postgresTest("only replays a run from the source environment", async ({ prisma }) => {
    const { prod, calls, call } = await seed(prisma);
    const prodRun = await createRun(prisma, prod);

    const result = await call({ runId: prodRun.friendlyId, targetEnvironment: "staging" });

    expect(textOf(result)).toContain("was not found in the dev environment. Use list_runs");
    expect(calls).toEqual([]);
  });

  postgresTest(
    "refuses another member's dev environment and creates no run",
    async ({ prisma }) => {
      const { a, staging, calls, replay } = await seed(prisma);
      const other = await createTestUser(prisma);
      await prisma.orgMember.create({
        data: { userId: other.id, organizationId: a.organization.id, role: "MEMBER" },
      });
      const stagingRun = await createRun(prisma, staging);
      const caller = await patCaller(prisma, other.id);

      const result = await replay(
        {
          projectRef: a.project.externalRef,
          environment: "staging",
          runId: stagingRun.friendlyId,
          targetEnvironment: "dev",
        },
        caller.identity,
        caller.request
      );

      expect(textOf(result)).toContain("Environment not found");
      expect(calls).toEqual([]);
    }
  );

  postgresTest("can't reach another project's environment", async ({ prisma }) => {
    const { calls, call } = await seed(prisma);

    const result = await call({ targetEnvironment: "preview", targetBranch: "feat-b" });

    expect(textOf(result)).toContain("Environment not found");
    expect(calls).toEqual([]);
  });

  postgresTest(
    "refuses a connection bound to one environment before looking up the target",
    async ({ prisma }) => {
      const { a, dev, calls, replay, args } = await seed(prisma);
      const caller = await uatCaller(prisma, a.user.id, {
        cap: ["write:runs", "trigger:tasks"],
        environmentId: dev.id,
      });
      const bound =
        "This connection is limited to one environment, so it can't replay into another one.";

      for (const targetBranch of ["feat-x", "no-such-branch"]) {
        const result = await replay(
          args({ targetEnvironment: "preview", targetBranch }),
          caller.identity,
          caller.request
        );
        expect(textOf(result), targetBranch).toContain(bound);
      }
      expect(calls).toEqual([]);
    }
  );

  const ROLES: Array<[string, (action: string, resource: Resource) => boolean, string]> = [
    [
      "write on runs",
      (action, r) => action === "write" && r.type === "runs" && r.envType === "PRODUCTION",
      "Replaying this run into prod needs permission to write runs there",
    ],
    [
      "trigger on the task",
      (action, r) => action === "trigger" && r.envType === "PRODUCTION",
      `Replaying this run into prod needs permission to trigger the ${TASK} task`,
    ],
    [
      "trigger on this task, not another",
      (action, r) => action === "trigger" && r.id !== undefined && r.id !== "other-task",
      `Replaying this run into prod needs permission to trigger the ${TASK} task`,
    ],
  ];

  postgresTest.for(ROLES)(
    "checks %s in the target environment",
    async ([, denies, refusal], { prisma }) => {
      const { calls, call } = await seed(prisma);
      withRole(denies);

      expect(textOf(await call({ targetEnvironment: "prod" }))).toContain(refusal);
      expect(calls).toEqual([]);
    }
  );

  postgresTest("rechecks the role when the approved call runs", async ({ prisma }) => {
    const { calls, call } = await seed(prisma);

    await expectPending(call({ targetEnvironment: "prod" }));
    await approveAll();
    withRole((action, r) => action === "trigger" && r.envType === "PRODUCTION");

    expect(textOf(await call({ targetEnvironment: "prod" }))).toContain(
      `needs permission to trigger the ${TASK} task`
    );
    expect(calls).toEqual([]);
  });

  postgresTest("asks even when the organization doesn't ask", async ({ prisma }) => {
    const { a, calls, replay, args } = await seed(prisma);
    resetConfirmations({ autoApprove: false, confirmationMode: async () => "skip" });
    const caller = await uatCaller(prisma, a.user.id, { cap: ["write:runs", "trigger:tasks"] });

    await expectPending(
      replay(args({ targetEnvironment: "staging" }), caller.identity, caller.request)
    );

    expect(calls).toEqual([]);
  });

  postgresTest("creates no run when the target is archived after approval", async ({ prisma }) => {
    const { featX, calls, call } = await seed(prisma);
    const target = { targetEnvironment: "preview", targetBranch: "feat-x" };

    await expectPending(call(target));
    await approveAll();
    await prisma.runtimeEnvironment.update({
      where: { id: featX.id },
      data: { archivedAt: new Date() },
    });

    expect(textOf(await call(target))).toContain("Environment not found");
    expect(calls).toEqual([]);
  });

  postgresTest(
    "a branch recreated with the same name after approval makes the approval stale",
    async ({ prisma }) => {
      const { preview, featX, featXVersion, calls, call } = await seed(prisma);
      const target = { targetEnvironment: "preview", targetBranch: "feat-x" };

      await expectPending(call(target));
      await approveAll();
      await prisma.runtimeEnvironment.update({
        where: { id: featX.id },
        data: { archivedAt: new Date() },
      });
      await deploy(prisma, await branch(prisma, preview, "feat-x"), [TASK], featXVersion);

      expect(textOf(await call(target))).toContain(STALE);
      expect(calls).toEqual([]);
    }
  );

  postgresTest("a deploy after approval makes the approval stale", async ({ prisma }) => {
    const { staging, calls, call } = await seed(prisma);

    await expectPending(call({ targetEnvironment: "staging" }));
    await approveAll();
    await deploy(prisma, staging, [TASK]);

    expect(textOf(await call({ targetEnvironment: "staging" }))).toContain(STALE);
    expect(calls).toEqual([]);
  });

  postgresTest("names why the target can't run the replay", async ({ prisma }) => {
    const { staging, prod, calls, call } = await seed(prisma);
    const stagingRun = await createRun(prisma, staging);
    const otherOnly = await deploy(prisma, prod, ["other-task"]);
    const failed = await deploy(prisma, staging, [TASK], undefined, "FAILED");
    const deploying = await deploy(prisma, staging, [TASK], undefined, "DEPLOYING");
    const fromStaging = { environment: "staging", runId: stagingRun.friendlyId };
    const noRegion = "region can't be set when replaying from or into a dev environment.";

    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { targetEnvironment: "prod", version: otherOnly },
        `Version ${otherOnly} of ${TASK} isn't deployed in prod.`,
      ],
      [
        { targetEnvironment: "staging", version: failed },
        `Version ${failed} isn't deployed in staging.`,
      ],
      [
        { targetEnvironment: "staging", version: deploying },
        `Version ${deploying} isn't deployed in staging.`,
      ],
      [{ targetEnvironment: "staging", region: "eu" }, noRegion],
      [{ ...fromStaging, targetEnvironment: "dev", region: "eu" }, noRegion],
      [
        { targetEnvironment: "prod" },
        `The ${TASK} task isn't in the current version of prod. Deploy it there first, or pass version.`,
      ],
      [
        { targetEnvironment: "staging", version: "19990101.1" },
        "Version 19990101.1 isn't deployed in staging.",
      ],
      [
        { ...fromStaging, targetEnvironment: "dev", version: "19990101.1" },
        "A replay into dev runs on the latest dev worker, so it can't take a version.",
      ],
      [
        { ...fromStaging, targetEnvironment: "dev" },
        `No dev worker has registered the ${TASK} task in dev.`,
      ],
      [{ targetEnvironment: "preview" }, "Pass targetBranch to replay into a preview branch."],
      [
        { targetEnvironment: "dev" },
        "The run is already in that environment. Use replay_run to replay it there.",
      ],
    ];
    for (const [target, refusal] of cases) {
      expect(textOf(await call(target)), refusal).toContain(refusal);
    }
    expect(calls).toEqual([]);
  });

  postgresTest("checks the task against the latest dev worker only", async ({ prisma }) => {
    const { dev, staging, calls, call } = await seed(prisma);
    await deploy(prisma, dev, [TASK]);
    await deploy(prisma, dev, ["other-task"]);
    const stagingRun = await createRun(prisma, staging);

    const result = await call({
      environment: "staging",
      runId: stagingRun.friendlyId,
      targetEnvironment: "dev",
    });

    expect(textOf(result)).toContain(`No dev worker has registered the ${TASK} task in dev.`);
    expect(calls).toEqual([]);
  });

  postgresTest(
    "breaks a dev worker createdAt tie by id, as the engine does",
    async ({ prisma }) => {
      const { dev, staging, calls, call } = await seed(prisma);
      const createdAt = new Date();
      const worker = async (id: string, slugs: string[]) => {
        const created = await prisma.backgroundWorker.create({
          data: {
            id,
            friendlyId: `worker_${id}`,
            contentHash: `hash_${id}`,
            version: `20260101.${id}`,
            metadata: {},
            projectId: dev.projectId,
            runtimeEnvironmentId: dev.id,
            createdAt,
          },
        });
        await prisma.backgroundWorkerTask.createMany({
          data: slugs.map((slug) => ({
            friendlyId: `task_${id}_${slug}`,
            slug,
            filePath: `src/trigger/${slug}.ts`,
            workerId: created.id,
            projectId: dev.projectId,
            runtimeEnvironmentId: dev.id,
          })),
        });
      };
      await worker(uniqueId("wa"), [TASK]);
      await worker(uniqueId("wb"), ["other-task"]);
      const stagingRun = await createRun(prisma, staging);

      const result = await call({
        environment: "staging",
        runId: stagingRun.friendlyId,
        targetEnvironment: "dev",
      });

      expect(textOf(result)).toContain(`No dev worker has registered the ${TASK} task in dev.`);
      expect(calls).toEqual([]);
    }
  );

  postgresTest("checks the queue against the latest dev worker", async ({ prisma }) => {
    const { a, dev, staging, calls, call } = await seed(prisma);
    const older = await deploy(prisma, dev, [TASK]);
    const newest = await deploy(prisma, dev, [TASK]);
    await prisma.taskQueue.create({
      data: {
        friendlyId: uniqueId("queue"),
        name: `task/${TASK}`,
        projectId: a.project.id,
        runtimeEnvironmentId: dev.id,
        workers: {
          connect: {
            projectId_runtimeEnvironmentId_version: {
              projectId: a.project.id,
              runtimeEnvironmentId: dev.id,
              version: older,
            },
          },
        },
      },
    });
    const stagingRun = await createRun(prisma, staging);

    const result = await call({
      environment: "staging",
      runId: stagingRun.friendlyId,
      targetEnvironment: "dev",
    });

    expect(textOf(result)).toContain(
      `Queue "task/${TASK}" isn't in version ${newest} of dev. Pass queue.`
    );
    expect(calls).toEqual([]);
  });

  postgresTest("a newer dev worker after approval makes the approval stale", async ({ prisma }) => {
    const { dev, staging, calls, call } = await seed(prisma);
    await deploy(prisma, dev, [TASK]);
    const stagingRun = await createRun(prisma, staging);
    const target = {
      environment: "staging",
      runId: stagingRun.friendlyId,
      targetEnvironment: "dev",
    };

    await expectPending(call(target));
    await approveAll();
    await deploy(prisma, dev, [TASK]);

    expect(textOf(await call(target))).toContain(STALE);
    expect(calls).toEqual([]);
  });

  postgresTest(
    "triggers a V2 run in the target with the region the confirmation showed",
    async ({ prisma }) => {
      const { staging, prod, caller, args } = await seed(prisma);
      const { TriggerTaskService } = await import("~/v3/services/triggerTask.server");
      const trigger = vi
        .spyOn(TriggerTaskService.prototype, "call")
        .mockResolvedValue({ run: { friendlyId: "run_triggered" } } as never);
      onTestFinished(() => trigger.mockRestore());
      const replay = createReplayToEnvironmentTools()[0]!.handler;
      const stagingRun = await createRun(prisma, staging);
      const call = () =>
        replay(
          args({
            environment: "staging",
            runId: stagingRun.friendlyId,
            targetEnvironment: "prod",
            region: "eu-central-1",
          }),
          caller.identity,
          caller.request
        );

      await expectPending(call());
      expect(pending()[0]!.preview).toContain('region: "eu-central-1"');
      await approveAll();
      expect(textOf(await call())).toContain("replayed into prod as run_triggered.");

      const [, environment, body] = trigger.mock.calls[0]!;
      expect(environment.id).toBe(prod.id);
      expect(body.options?.region).toBe("eu-central-1");
    }
  );

  postgresTest("refuses a region for a V1 run before asking", async ({ prisma }) => {
    const { staging, calls, call } = await seed(prisma);
    const v1Run = await createRun(prisma, staging, "V1");

    const result = await call({
      environment: "staging",
      runId: v1Run.friendlyId,
      targetEnvironment: "prod",
      region: "eu-central-1",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('source="replay-error"');
    expect(textOf(result)).toContain("region");
    expect(pending()).toEqual([]);
    expect(calls).toEqual([]);
  });

  postgresTest("asks for a buffered window run only with an array payload", async ({ prisma }) => {
    const { staging, calls, call } = await seed(prisma);
    const window = await createRun(prisma, staging, "V2", true);
    const plain = await createRun(prisma, staging);
    const replay = (run: { friendlyId: string }, payload: unknown) =>
      call({ environment: "staging", runId: run.friendlyId, targetEnvironment: "prod", payload });

    const refused = await replay(window, { order: 42 });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Pass payload as an array of items");
    expect(pending()).toEqual([]);
    expect(calls).toEqual([]);

    await expectPending(replay(window, [{ order: 42 }]));
    expect(pending()[0]!.preview).toContain('Payload: [{"order":42}]');
    await expectPending(replay(plain, { order: 42 }));
    await approveAll();
    expect(textOf(await replay(window, [{ order: 42 }]))).toContain("as run_replayed");
    expect(textOf(await replay(plain, { order: 42 }))).toContain("as run_replayed");
    expect(calls).toHaveLength(2);
  });

  postgresTest(
    "refuses a target archived on the primary while the replica still shows it",
    async ({ prisma }) => {
      const { featX, calls, call } = await seed(prisma);
      await prisma.runtimeEnvironment.update({
        where: { id: featX.id },
        data: { archivedAt: new Date() },
      });
      const lagging = {
        findFirst: async (args: Parameters<PrismaClient["runtimeEnvironment"]["findFirst"]>[0]) => {
          const row = await prisma.runtimeEnvironment.findFirst(args);
          return row && { ...row, archivedAt: null };
        },
      };
      mocks.replica = new Proxy(prisma as unknown as Record<string | symbol, unknown>, {
        get: (target, prop) => (prop === "runtimeEnvironment" ? lagging : target[prop]),
      });

      const result = await call({ targetEnvironment: "preview", targetBranch: "feat-x" });

      expect(textOf(result)).toContain("Environment not found");
      expect(calls).toEqual([]);
    }
  );
});
