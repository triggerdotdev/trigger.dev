import { beforeEach, describe, expect, it, vi } from "vitest";

// Drives the real replay route action with a payload override nested too deeply to serialize.
// Auth, the run store and the replay service are spies.
const H = vi.hoisted(() => ({
  environment: undefined as any,
  replay: undefined as any,
  loggerError: undefined as any,
}));

vi.mock("~/db.server", async () => {
  const { Prisma } = await import("@trigger.dev/database");
  return {
    prisma: {},
    $replica: {},
    runOpsNewReplicaClient: {},
    runOpsLegacyReplica: {},
    runOpsSplitReadEnabled: false,
    sqlDatabaseSchema: Prisma.sql([`public`]),
  };
});

vi.mock("~/services/rbac.server", () => ({
  rbac: {
    authenticateBearer: async () => ({
      ok: true,
      environment: H.environment,
      subject: { type: "private" },
      ability: { can: () => true, canSuper: () => true },
      jwt: undefined,
    }),
  },
}));

vi.mock("~/v3/mollifier/resolveRunForMutation.server", () => ({
  resolveRunForMutation: async () => ({ friendlyId: "run_1", taskIdentifier: "my-task" }),
}));

vi.mock("~/v3/runStore.server", () => ({
  runStore: {
    findRun: async () => ({ id: "run_internal", friendlyId: "run_1", taskIdentifier: "my-task" }),
  },
}));

vi.mock("~/v3/services/replayTaskRun.server", () => ({
  ReplayTaskRunService: class {
    call(...args: unknown[]) {
      return H.replay(...args);
    }
  },
}));

import { logger } from "~/services/logger.server";
import { action } from "~/routes/api.v1.runs.$runParam.replay";

// JSON.parse accepts this depth, JSON.stringify doesn't.
const deep = (n: number) => '{"a":'.repeat(n) + "{}" + "}".repeat(n);

function replay(raw: string) {
  return action({
    request: new Request("http://localhost/api/v1/runs/run_1/replay", {
      method: "POST",
      headers: { Authorization: "Bearer tr_prod_1", "Content-Type": "application/json" },
      body: raw,
    }),
    params: { runParam: "run_1" },
    context: {},
  } as any);
}

beforeEach(() => {
  H.environment = {
    id: "env_1",
    type: "PRODUCTION",
    slug: "prod",
    apiKey: "tr_prod_1",
    organizationId: "org_1",
    projectId: "proj_1",
    organization: { id: "org_1", slug: "org-1", title: "Org", featureFlags: {} },
    project: { id: "proj_1", name: "Project", externalRef: "proj_1" },
  };
  H.replay = vi.fn(async () => ({ friendlyId: "run_2" }));
  H.loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

describe("replay route with a bad payload override", () => {
  // Catches: a payload override too deeply nested to serialize was logged as an error and answered
  // with the stack overflow message instead of saying what is wrong with the payload.
  it("answers 400 naming the payload, replays nothing and logs no error", async () => {
    const response = await replay(`{"payload":${deep(10_000)}}`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Payload is too deeply nested to serialize" });
    expect(H.replay).not.toHaveBeenCalled();
    expect(H.loggerError).not.toHaveBeenCalled();
  });

  it("still replays with a normal payload override", async () => {
    const response = await replay('{"payload":{"hello":"world"}}');

    expect(response.status).toBe(200);
    expect(H.replay.mock.calls[0][1].payload).toBe('{"hello":"world"}');
  });
});
