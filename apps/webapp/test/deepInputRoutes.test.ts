import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SessionsModule from "~/services/realtime/sessions.server";

// Drives real API routes with bodies nested deeper than JSON.stringify, superjson or a recursive
// Zod schema can handle. JSON.parse accepts them, so they reach the route.
const H = vi.hoisted(() => ({
  environment: undefined as any,
  appendPart: undefined as any,
  ensureRunThenAppend: undefined as any,
}));

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));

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

vi.mock("~/v3/runStore.server", () => ({
  runStore: {
    findRun: async () => ({
      id: "run_internal",
      friendlyId: "run_1",
      completedAt: null,
      realtimeStreamsVersion: "v1",
    }),
    findRunOnPrimary: async () => null,
  },
}));
vi.mock("~/services/realtime/v1StreamsGlobal.server", () => ({
  getRealtimeStreamInstance: () => ({ appendPart: (...args: unknown[]) => H.appendPart(...args) }),
}));
vi.mock("~/services/inputStreamWaitpointCache.server", () => ({
  getInputStreamWaitpoint: async () => null,
  deleteInputStreamWaitpoint: async () => undefined,
}));

vi.mock("~/services/realtime/sessions.server", async (importOriginal) => ({
  sessionRowKeys: (await importOriginal<typeof SessionsModule>()).sessionRowKeys,
  resolveSessionWithWriterFallback: async () => ({
    id: "session_internal",
    friendlyId: "session_1",
    externalId: null,
    closedAt: null,
    expiresAt: null,
  }),
  canonicalSessionAddressingKey: () => "session_1",
}));
vi.mock("~/services/realtime/sessionChannelAppend.server", () => ({
  ensureRunThenAppend: (...args: unknown[]) => H.ensureRunThenAppend(...args),
}));

vi.mock("~/services/logger.server", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { json } from "@remix-run/server-runtime";
import { UpdateMetadataRequestBody } from "@trigger.dev/core/v3";
import { createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { action as inputStreamSendAction } from "~/routes/realtime.v1.streams.$runId.input.$streamId";
import { action as sessionAppendAction } from "~/routes/realtime.v1.sessions.$session.$io.append";

const deep = (n: number) => '{"a":'.repeat(n) + "{}" + "}".repeat(n);

function post(url: string, raw: string, method = "POST") {
  return new Request(url, {
    method,
    headers: {
      Authorization: "Bearer tr_prod_1",
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
    },
    body: raw,
  });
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
  H.appendPart = vi.fn(async () => undefined);
  H.ensureRunThenAppend = vi.fn(async () => ({ ok: true, seq: 1, ensure: { ok: false } }));
});

describe("route builder body validation", () => {
  // The same recursive schema the run metadata PUT route validates against.
  const { action } = createActionApiRoute(
    { body: UpdateMetadataRequestBody, method: "PUT" },
    async () => json({ ok: true })
  );
  const put = (raw: string) =>
    action({
      request: post("http://localhost/api/v1/runs/run_1/metadata", raw, "PUT"),
      params: {},
      context: {},
    } as any);

  // Catches: a recursive body schema overflowed the stack in safeParse, and the builder's catch
  // answered 500 instead of a 400.
  it("answers 400 for a body nested deeper than the schema can validate", async () => {
    const response = await put(`{"metadata":{"x":${deep(10_000)}}}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Validation error: Request body is too deeply nested",
    });
  });

  it("still validates a normal body", async () => {
    expect((await put('{"metadata":{"x":{"y":1}}}')).status).toBe(200);
  });
});

describe("input stream send", () => {
  const send = (raw: string) =>
    inputStreamSendAction({
      request: post("http://localhost/realtime/v1/streams/run_1/input/s1", raw),
      params: { runId: "run_1", streamId: "s1" },
      context: {},
    } as any);

  // Catches: deep data overflowed JSON.stringify with a RangeError (a 500) instead of a 400.
  it("answers 400 for data too deeply nested to serialize, and appends nothing", async () => {
    const response = await send(`{"data":${deep(10_000)}}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Data is too deeply nested to serialize",
    });
    expect(H.appendPart).not.toHaveBeenCalled();
  });

  // Catches: a body that isn't JSON threw a SyntaxError from request.json() (a 500).
  it("answers 400 for a malformed JSON body", async () => {
    const response = await send('{"data":');
    expect(response.status).toBe(400);
    expect(H.appendPart).not.toHaveBeenCalled();
  });

  it("still appends normal data", async () => {
    expect((await send('{"data":{"hello":"world"}}')).status).toBe(200);
    expect(H.appendPart.mock.calls[0][0]).toBe('{"hello":"world"}');
  });
});

describe("session .in append", () => {
  const append = (raw: string) =>
    sessionAppendAction({
      request: post("http://localhost/realtime/v1/sessions/session_1/in/append", raw),
      params: { session: "session_1", io: "in" },
      context: {},
    } as any);

  // Catches: stripping a forged field forced a reserialize, which overflowed on a deep record (a
  // 500). The part must be refused, never passed through with the forged field still in it.
  it("answers 400 when a record that must be sanitized is too deeply nested, and appends nothing", async () => {
    const response = await append(
      `{"kind":"message","payload":{"channelEvent":true,"x":${deep(10_000)}}}`
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      error: "Record is too deeply nested to serialize",
    });
    expect(H.ensureRunThenAppend).not.toHaveBeenCalled();
  });

  it("still strips a forged field from a normal record", async () => {
    const response = await append('{"kind":"message","payload":{"channelEvent":true,"x":1}}');
    expect(response.status).toBe(200);
    expect(H.ensureRunThenAppend.mock.calls[0][0].part).toBe(
      '{"kind":"message","payload":{"x":1}}'
    );
  });
});
