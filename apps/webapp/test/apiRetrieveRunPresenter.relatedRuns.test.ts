import { buildJwtAbility } from "@trigger.dev/rbac";
import { describe, expect, it, vi } from "vitest";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));
vi.mock("~/v3/runStore.server", () => ({ runStore: {} }));
vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({ controlPlaneResolver: {} }));
vi.mock("~/v3/mollifier/readFallback.server", () => ({}));
vi.mock("~/v3/objectStore.server", () => ({}));
vi.mock("~/v3/tracer.server", () => ({ tracer: {} }));
vi.mock("~/v3/tracing.server", () => ({
  startSpanWithEnv: (_tracer: unknown, _name: string, _env: unknown, fn: () => unknown) => fn(),
}));

import { CURRENT_API_VERSION } from "~/api/versions";
import {
  ApiRetrieveRunPresenter,
  type FoundRun,
} from "~/presenters/v3/ApiRetrieveRunPresenter.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";

function relatedRun(friendlyId: string, taskIdentifier: string, runTags: string[]) {
  return {
    id: `id_${friendlyId}`,
    friendlyId,
    status: "EXECUTING" as const,
    taskIdentifier,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    startedAt: null,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    completedAt: null,
    expiredAt: null,
    delayUntil: null,
    metadata: JSON.stringify({ owner: friendlyId }),
    metadataType: "application/json",
    ttl: null,
    costInCents: 0,
    baseCostInCents: 0,
    usageDurationMs: 0,
    idempotencyKey: null,
    idempotencyKeyOptions: null,
    isTest: false,
    depth: 0,
    scheduleId: null,
    workerQueue: "",
    region: "",
    lockedToVersionId: null,
    lockedToVersion: null,
    resumeParentOnCompletion: false,
    batch: null,
    runTags,
  };
}

function foundRun(): FoundRun {
  const parent = relatedRun("run_parent", "parent-task", ["shared", "parent-tag"]);
  return {
    ...relatedRun("run_self", "self-task", ["shared"]),
    traceId: "trace",
    priorityMs: 0,
    concurrencyKey: null,
    payload: "{}",
    payloadType: "application/json",
    output: null,
    outputType: "application/json",
    error: null,
    attempts: [],
    attemptNumber: 0,
    annotations: null,
    engine: "V2",
    taskEventStore: "taskEvent",
    parentTaskRun: parent,
    rootTaskRun: parent,
    childRuns: [relatedRun("run_child", "child-task", ["child-tag"])],
    isBuffered: false,
  };
}

const env = { id: "env_1" } as AuthenticatedEnvironment;

async function relatedMetadata(ability?: Parameters<ApiRetrieveRunPresenter["call"]>[2]) {
  const result = await new ApiRetrieveRunPresenter(CURRENT_API_VERSION).call(
    foundRun(),
    env,
    ability
  );
  return {
    own: result.metadata,
    root: result.relatedRuns.root?.metadata,
    parent: result.relatedRuns.parent?.metadata,
    children: result.relatedRuns.children.map((child) => child.metadata),
  };
}

describe("ApiRetrieveRunPresenter related runs", () => {
  it("includes every related run's metadata without an ability", async () => {
    expect(await relatedMetadata()).toEqual({
      own: { owner: "run_self" },
      root: { owner: "run_parent" },
      parent: { owner: "run_parent" },
      children: [{ owner: "run_child" }],
    });
  });

  it("includes related run metadata for an ability that reads all runs", async () => {
    expect(await relatedMetadata(buildJwtAbility(["read:runs"]))).toEqual({
      own: { owner: "run_self" },
      root: { owner: "run_parent" },
      parent: { owner: "run_parent" },
      children: [{ owner: "run_child" }],
    });
  });

  it("includes metadata only for related runs the ability can read", async () => {
    expect(await relatedMetadata(buildJwtAbility(["read:runs:run_self"]))).toEqual({
      own: { owner: "run_self" },
      root: undefined,
      parent: undefined,
      children: [undefined],
    });
  });

  it("matches related runs by task and tag", async () => {
    expect(
      await relatedMetadata(
        buildJwtAbility(["read:runs:run_self", "read:tags:shared", "read:tasks:child-task"])
      )
    ).toEqual({
      own: { owner: "run_self" },
      root: { owner: "run_parent" },
      parent: { owner: "run_parent" },
      children: [{ owner: "run_child" }],
    });
  });

  it("keeps the other related run fields", async () => {
    const result = await new ApiRetrieveRunPresenter(CURRENT_API_VERSION).call(
      foundRun(),
      env,
      buildJwtAbility(["read:runs:run_self"])
    );
    expect(result.relatedRuns.parent).toMatchObject({
      id: "run_parent",
      taskIdentifier: "parent-task",
      status: "EXECUTING",
      tags: ["parent-tag", "shared"],
    });
    expect(result.relatedRuns.children.map((child) => child.id)).toEqual(["run_child"]);
  });
});
