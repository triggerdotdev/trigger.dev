import { beforeEach, describe, expect, it, vi } from "vitest";

// Drives the real waitpoint route actions with bad caller input. Auth, the engine, the run store
// and the tag model are spies, so the tests can check nothing was created or completed.
const H = vi.hoisted(() => ({
  environment: undefined as any,
  createManualWaitpoint: undefined as any,
  completeWaitpoint: undefined as any,
  createWaitpointTag: undefined as any,
  findWaitpoint: undefined as any,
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

vi.mock("~/v3/engineVersion.server", () => ({ resolveRunIdMintKind: async () => "cuid" }));
vi.mock("~/v3/runOpsMigration/runOpsMintShard.server", () => ({
  resolveMintShard: async () => undefined,
}));
vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({
  controlPlaneResolver: { resolveAuthenticatedEnv: async () => H.environment },
}));
vi.mock("~/services/httpCallback.server", () => ({
  verifyHttpCallbackHash: () => true,
  generateHttpCallbackUrl: () => "http://localhost/callback",
  httpCallbackKey: () => "callback-key",
  serverHttpCallbackKey: () => "callback-key",
}));

vi.mock("~/v3/runEngine.server", () => ({
  engine: {
    createManualWaitpoint: (...args: unknown[]) => H.createManualWaitpoint(...args),
    completeWaitpoint: (...args: unknown[]) => H.completeWaitpoint(...args),
    blockRunWithWaitpoint: async () => ({}),
    waitpointSystem: { isWaitpointStoreEnabled: async () => false },
  },
}));

vi.mock("~/v3/runStore.server", () => ({
  // The token routes ask whether the in-memory run store is registered before arming the
  // completion guard; this test runs without it.
  memoryDbStoreRegistered: () => false,
  runStore: {
    findRun: async () => ({
      id: "run_internal",
      friendlyId: "run_1",
      realtimeStreamsVersion: "v1",
    }),
    findRunOnPrimary: async () => null,
    findWaitpoint: (...args: unknown[]) => H.findWaitpoint(...args),
    findWaitpointOnPrimary: async () => null,
  },
}));

vi.mock("~/models/waitpointTag.server", () => ({
  MAX_TAGS_PER_WAITPOINT: 10,
  createWaitpointTag: (...args: unknown[]) => H.createWaitpointTag(...args),
}));

vi.mock("~/services/realtime/sessions.server", () => ({
  resolveSessionByIdOrExternalId: async () => null,
  canonicalSessionAddressingKey: () => "addr_1",
  isSessionFriendlyIdForm: () => false,
}));
vi.mock("~/services/realtime/v1StreamsGlobal.server", () => ({
  getRealtimeStreamInstance: () => ({
    readRecords: async () => [],
    readSessionStreamRecords: async () => [],
  }),
}));
vi.mock("~/services/inputStreamWaitpointCache.server", () => ({
  setInputStreamWaitpoint: async () => undefined,
  deleteInputStreamWaitpoint: async () => undefined,
}));
vi.mock("~/services/sessionStreamWaitpointCache.server", () => ({
  addSessionStreamWaitpoint: async () => undefined,
  removeSessionStreamWaitpoint: async () => undefined,
}));
vi.mock("~/services/publicAccessTokenResponse.server", () => ({
  publicAccessTokenResponseHeaders: async () => ({}),
}));
vi.mock("~/services/logger.server", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { action as createTokenAction } from "~/routes/api.v1.waitpoints.tokens";
import { action as completeTokenAction } from "~/routes/api.v1.waitpoints.tokens.$waitpointFriendlyId.complete";
import { action as callbackAction } from "~/routes/api.v1.waitpoints.tokens.$waitpointFriendlyId.callback.$hash";
import { action as inputStreamWaitAction } from "~/routes/api.v1.runs.$runFriendlyId.input-streams.wait";
import { action as sessionStreamWaitAction } from "~/routes/api.v1.runs.$runFriendlyId.session-streams.wait";

const WAITPOINT_FRIENDLY_ID = `waitpoint_${"c".repeat(25)}`;

function post(url: string, raw: string) {
  return new Request(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${H.environment.apiKey}`,
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
    },
    body: raw,
  });
}

// JSON.parse accepts this depth, JSON.stringify doesn't.
const deep = (n: number) => '{"a":'.repeat(n) + "{}" + "}".repeat(n);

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
  H.createManualWaitpoint = vi.fn(async () => ({
    waitpoint: { id: "c".repeat(25), type: "MANUAL" },
    isCached: false,
  }));
  H.completeWaitpoint = vi.fn(async () => ({}));
  H.createWaitpointTag = vi.fn(async ({ tag }: { tag: string }) => ({ id: tag, name: tag }));
  H.findWaitpoint = vi.fn(async () => ({
    id: "c".repeat(25),
    status: "PENDING",
    environmentId: "env_1",
  }));
});

describe("waitpoint timeout too far in the future", () => {
  const routes = [
    {
      name: "token create",
      call: (raw: string) =>
        createTokenAction({
          request: post("http://localhost/api/v1/waitpoints/tokens", raw),
          params: {},
          context: {},
        } as any),
      body: {},
    },
    {
      name: "input stream wait",
      call: (raw: string) =>
        inputStreamWaitAction({
          request: post("http://localhost/api/v1/runs/run_1/input-streams/wait", raw),
          params: { runFriendlyId: "run_1" },
          context: {},
        } as any),
      body: { streamId: "s1" },
    },
    {
      name: "session stream wait",
      call: (raw: string) =>
        sessionStreamWaitAction({
          request: post("http://localhost/api/v1/runs/run_1/session-streams/wait", raw),
          params: { runFriendlyId: "run_1" },
          context: {},
        } as any),
      body: { session: "chat_1", io: "out" },
    },
  ];

  for (const route of routes) {
    // Catches: an overflowing timeout parsed to undefined and created a waitpoint that never
    // times out (a 200), where it used to fail with a 500.
    it(`${route.name}: answers 400 and creates no waitpoint`, async () => {
      const response = await route.call(
        JSON.stringify({ ...route.body, timeout: "99999999999w", tags: ["t1"] })
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Timeout is too far in the future" });
      expect(H.createManualWaitpoint).not.toHaveBeenCalled();
      expect(H.createWaitpointTag).not.toHaveBeenCalled();
    });

    it(`${route.name}: still creates a waitpoint with a normal timeout`, async () => {
      const response = await route.call(JSON.stringify({ ...route.body, timeout: "1h" }));
      expect(response.status).toBe(200);
      expect(H.createManualWaitpoint.mock.calls[0][0].timeout).toBeInstanceOf(Date);
    });
  }
});

describe("waitpoint completion body nested too deeply", () => {
  const message = "Request body is nested too deeply";

  const complete = (raw: string) =>
    completeTokenAction({
      request: post(
        `http://localhost/api/v1/waitpoints/tokens/${WAITPOINT_FRIENDLY_ID}/complete`,
        raw
      ),
      params: { waitpointFriendlyId: WAITPOINT_FRIENDLY_ID },
      context: {},
    } as any);

  const callback = (raw: string) =>
    callbackAction({
      request: post(
        `http://localhost/api/v1/waitpoints/tokens/${WAITPOINT_FRIENDLY_ID}/callback/hash`,
        raw
      ),
      params: { waitpointFriendlyId: WAITPOINT_FRIENDLY_ID, hash: "hash" },
      context: {},
    } as any);

  // Catches: data too deep to serialize failed later as a 500 instead of a 400.
  it("token complete and callback: answer 400 for deep data, and complete nothing", async () => {
    for (const response of [
      await complete(`{"data":${deep(10_000)}}`),
      await callback(deep(10_000)),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: message });
    }
    expect(H.completeWaitpoint).not.toHaveBeenCalled();
  });

  it("token complete and callback still complete with normal data", async () => {
    expect((await complete('{"data":{"approved":true}}')).status).toBe(200);
    expect((await callback('{"approved":true}')).status).toBe(200);
    expect(H.completeWaitpoint).toHaveBeenCalledTimes(2);
  });
});
