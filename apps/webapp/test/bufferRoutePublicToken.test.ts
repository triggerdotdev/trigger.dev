import { describe, expect, it, vi } from "vitest";
import { fromZodError } from "zod-validation-error";

const H = vi.hoisted(() => ({
  handler: undefined as undefined | ((args: any) => Promise<Response>),
  config: undefined as undefined | { body: { safeParse: (body: unknown) => any } },
  buffered: 0,
}));

vi.mock("~/services/routeBuilders/apiBuilder.server", () => ({
  createActionApiRoute: (config: any, handler: any) => {
    H.config = config;
    H.handler = handler;
    return { action: vi.fn(), loader: vi.fn() };
  },
}));
vi.mock("~/services/logger.server", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("~/v3/buffer/bufferedTasksFlag.server", () => ({ bufferedTasksEnabled: () => true }));
vi.mock("~/v3/buffer/bufferRefusals.server", () => ({ rememberBufferRefusal: vi.fn() }));
vi.mock("~/v3/buffer/bufferStore.server", () => ({ BufferResponseError: class {} }));
vi.mock("~/v3/buffer/bufferTrigger.server", () => ({ BufferRateLimitError: class {} }));
vi.mock("~/v3/services/baseService.server", () => ({ ServiceValidationError: class {} }));
vi.mock("~/v3/buffer/bufferTaskItems.server", () => ({
  bufferTaskItems: async () => {
    H.buffered++;
  },
}));

async function call(type: "PUBLIC_JWT" | "PRIVATE") {
  await import("~/routes/api.v1.tasks.$taskId.buffer");
  return H.handler!({
    params: { taskId: "report" },
    body: { items: [{ payload: 1, bufferKey: "user_1" }] },
    request: new Request("http://localhost/api/v1/tasks/report/buffer", { method: "POST" }),
    authentication: {
      type,
      environment: { id: "env_1", organization: { featureFlags: {} } },
    },
  });
}

describe("buffer route authentication", () => {
  // Catches: a frontend public token adding items to another user's window by picking its bufferKey.
  it("refuses public access tokens with a 403 that isn't retried", async () => {
    const response = await call("PUBLIC_JWT");
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect((await response.json()).error).toMatch(/secret key/);
    expect(H.buffered).toBe(0);
  });

  it("accepts a secret key", async () => {
    const response = await call("PRIVATE");
    expect(response.status).toBe(202);
    expect(H.buffered).toBe(1);
  });
});

describe("buffer route body", () => {
  // The route builder answers a body its schema refuses with a 400 carrying this message.
  async function refusal(bufferKey: string) {
    await import("~/routes/api.v1.tasks.$taskId.buffer");
    const parsed = H.config!.body.safeParse({ items: [{ payload: 1, options: { bufferKey } }] });
    return parsed.success ? undefined : fromZodError(parsed.error).toString();
  }

  it("accepts a 128-character bufferKey and refuses 129 naming the field and the limit", async () => {
    expect(await refusal("k".repeat(128))).toBeUndefined();
    const message = await refusal("k".repeat(129));
    expect(message).toMatch(/bufferKey/);
    expect(message).toMatch(/128/);
  });
});
