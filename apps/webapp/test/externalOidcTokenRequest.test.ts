import { heteroPostgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { RunId } from "@trigger.dev/core/v3/isomorphic";
import { describe, expect, it } from "vitest";
import { ExternalOidcTokenRequest } from "~/services/oidc/externalOidcTokenRequest";

describe("external OIDC token requests", () => {
  // Catches: breaking existing callers or treating an explicitly disabled option as an opt-in.
  it.each([
    { audience: "custom-service" },
    { audience: "custom-service", awsSessionTags: false },
    { audience: "sts.amazonaws.com", awsSessionTags: true },
  ])("accepts supported token options: %j", (request) => {
    expect(ExternalOidcTokenRequest.safeParse(request).success).toBe(true);
  });

  // Catches: accepting caller-chosen authorization attributes or tagging non-AWS tokens.
  it.each([
    { audience: "custom-service", awsSessionTags: true },
    { audience: "sts.amazonaws.com", awsSessionTags: "true" },
    { audience: "sts.amazonaws.com", awsSessionTags: { TriggerTaskId: "another-task" } },
    { audience: "sts.amazonaws.com", awsSessionTags: true, taskId: "another-task" },
  ])("rejects unsupported tag requests: %j", (request) => {
    expect(ExternalOidcTokenRequest.safeParse(request).success).toBe(false);
  });
});

// Catches: the token's run check reading a writer instead of the replica. Today it asks the
// replica, so an executing run the replica has not seen yet gets no token.
heteroPostgresTest(
  "the executing-run check reads the replica, so a run it has not seen yet is not found",
  async ({ prisma14: writer, prisma17: replica, uri14, uri17 }) => {
    const scope = { organizationId: "oidc_org", projectId: "oidc_project" };
    const environmentId = "oidc_environment";
    for (const db of [writer, replica]) {
      await db.organization.create({ data: { id: scope.organizationId, title: "o", slug: "o" } });
      await db.project.create({
        data: {
          id: scope.projectId,
          name: "o",
          slug: "o",
          externalRef: "proj_oidc",
          organizationId: scope.organizationId,
        },
      });
      await db.runtimeEnvironment.create({
        data: {
          id: environmentId,
          slug: "prod",
          type: "PRODUCTION",
          apiKey: "tr_prod_oidc",
          pkApiKey: "pk_prod_oidc",
          shortcode: "oidc",
          ...scope,
        },
      });
    }
    const createRun = (db: PrismaClient, run: { id: string; friendlyId: string }) =>
      db.taskRun.create({
        data: {
          ...run,
          taskIdentifier: "oidc-task",
          payload: "{}",
          traceId: run.id,
          spanId: run.id,
          queue: "task/oidc-task",
          runtimeEnvironmentId: environmentId,
          environmentType: "PRODUCTION",
          engine: "V2",
          status: "EXECUTING",
          attemptNumber: 1,
          ...scope,
        },
      });
    const replicated = RunId.generate();
    const unreplicated = RunId.generate();
    await createRun(writer, replicated);
    await createRun(replica, replicated);
    await createRun(writer, unreplicated);

    // The module's singletons read these when it loads: one writer, one replica, no run-ops split.
    Object.assign(process.env, {
      DATABASE_URL: uri14,
      DIRECT_URL: uri14,
      CONTROL_PLANE_DATABASE_URL: uri14,
      DATABASE_READ_REPLICA_URL: uri17,
      CONTROL_PLANE_DATABASE_READ_REPLICA_URL: uri17,
      TRIGGER_MOLLIFIER_ENABLED: "0",
    });
    for (const name of [
      "RUN_OPS_SPLIT_ENABLED",
      "RUN_OPS_DATABASE_URL",
      "RUN_OPS_LEGACY_DATABASE_URL",
      "RUN_OPS_EXPECT_CONTROL_PLANE_SPLIT",
      "RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL",
      "RUN_ENGINE_WAITPOINT_STORE_REDIS_URL",
    ]) {
      delete process.env[name];
    }
    const { findExecutingRun } = await import("~/services/oidc/externalOidc.server");
    const identity = (runId: string) => ({ ...scope, environmentId, runId, attempt: 1 });

    expect(await findExecutingRun(identity(replicated.friendlyId))).toEqual({
      taskId: "oidc-task",
    });
    expect(await findExecutingRun(identity(unreplicated.friendlyId))).toBeNull();
  },
  60_000
);
