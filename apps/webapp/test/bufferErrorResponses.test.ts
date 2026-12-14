import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  handler: undefined as undefined | ((args: any) => Promise<Response>),
  taskItems: async (): Promise<void> => {},
  storeCheck: async (): Promise<void> => {},
  append: async (_item?: { data?: string }): Promise<void> => {},
  accepted: 0,
  over: undefined as undefined | { cap: "windows" | "items"; limit: number },
}));

vi.mock("~/env.server", () => ({ env: H.env }));
vi.mock("~/v3/objectStore.server", () => ({}));
vi.mock("~/v3/buffer/bufferStore.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getBufferStore: () => ({}),
}));
vi.mock("~/v3/services/baseService.server", async () => ({
  ServiceValidationError: (await import("~/v3/services/common.server")).ServiceValidationError,
}));
vi.mock("~/services/logger.server", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("~/v3/buffer/bufferRateLimit.server", () => ({
  limitBufferIngest: async () => ({ success: true, limit: 1000, remaining: 999, reset: 0 }),
}));
vi.mock("~/services/routeBuilders/apiBuilder.server", () => ({
  createActionApiRoute: (_config: unknown, handler: any) => {
    H.handler = handler;
    return { action: vi.fn(), loader: vi.fn() };
  },
}));
vi.mock("~/v3/buffer/bufferedTasksFlag.server", () => ({ bufferedTasksEnabled: () => true }));
vi.mock("~/v3/featureFlags.server", () => ({
  orgFlags: (org: { featureFlags: unknown }) => org.featureFlags,
}));
vi.mock("~/v3/buffer/bufferRefusals.server", () => ({ rememberBufferRefusal: vi.fn() }));
vi.mock("~/v3/buffer/bufferTaskItems.server", () => ({
  bufferTaskItems: () => H.taskItems(),
}));
vi.mock("~/v3/buffer/bufferStoreCheck.server", () => ({
  assertBufferStoreSupported: () => H.storeCheck(),
}));
vi.mock("~/v3/buffer/bufferIngest.server", () => ({
  getBufferIngest: () => ({ append: (item: { data?: string }) => H.append(item), pendingItems: 0 }),
}));
vi.mock("~/v3/buffer/bufferHeld.server", () => ({
  BufferHeldTotals: class {
    over() {
      return H.over;
    }
    accepted() {
      H.accepted++;
    }
  },
}));

import { BufferResponseError, bufferUnavailableError } from "~/v3/buffer/bufferStore.server";
import {
  BUFFER_INGEST_SECRET_HEADER,
  BufferRateLimitError,
  bufferItems,
  ingestBufferedItems,
} from "~/v3/buffer/bufferTrigger.server";
import { ServiceValidationError } from "~/v3/services/common.server";

const SECRET = "ingest-secret";
const unsupported = () =>
  new BufferResponseError("Buffered tasks aren't available on this server.", 501, {
    "x-should-retry": "false",
  });

beforeEach(() => {
  for (const key of Object.keys(H.env)) delete H.env[key];
  Object.assign(H.env, {
    BUFFERED_TASKS_INGEST_RATE_LIMIT_PER_SECOND: 1000,
    BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST: 2000,
    BUFFERED_TASKS_INGEST_SECRET: SECRET,
  });
  H.taskItems = async () => {};
  H.storeCheck = async () => {};
  H.append = async () => {};
  H.accepted = 0;
  H.over = undefined;
  vi.unstubAllGlobals();
});

describe("API server forwarding to ingest", () => {
  function buffer() {
    H.env.BUFFERED_TASKS_ROLE = "api";
    H.env.BUFFERED_TASKS_INGEST_ORIGIN = "http://ingest.internal";
    return bufferItems({
      taskId: "report",
      environment: { id: "env_1" } as never,
      config: { maxItems: 100, maxDelay: "5s" },
      items: [{ payload: 1, options: { bufferKey: "user_1" } }],
    }).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  function ingestAnswers(response: Response | Error) {
    vi.stubGlobal("fetch", async () => {
      if (response instanceof Error) throw response;
      return response;
    });
  }

  // Catches: ingest's own refusal of the forward (a wrong secret, an API server whose role
  // config points at a non-ingest server, a body the other version can't parse mid-deploy)
  // reaching the caller as a 401, 404 or 400 that the SDK doesn't retry.
  it("turns ingest refusing the forward itself into a 503 the SDK retries", async () => {
    for (const status of [401, 404, 400]) {
      ingestAnswers(Response.json({ error: "Invalid buffered items" }, { status }));
      const error = await buffer();
      expect(error).toBeInstanceOf(BufferResponseError);
      expect((error as BufferResponseError).status).toBe(503);
      expect((error as BufferResponseError).headers["retry-after"]).toBe("2");
    }
  });

  // Catches: an ingest server that takes a forward and never answers holding every caller (and
  // the request bodies) with no deadline.
  it("returns 503 when ingest never answers", { timeout: 2_000 }, async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 50);
      return controller.signal;
    });
    vi.stubGlobal(
      "fetch",
      (_url: string, init?: RequestInit) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
        )
    );
    try {
      expect(((await buffer()) as BufferResponseError).status).toBe(503);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("returns 503 when ingest can't be reached", async () => {
    ingestAnswers(new Error("connect ECONNREFUSED"));
    expect(((await buffer()) as BufferResponseError).status).toBe(503);
  });

  it("passes on a held cap's 429 with its headers and an unsupported store's 501", async () => {
    const headers = {
      "x-ratelimit-limit": "10",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1",
    };
    ingestAnswers(Response.json({ results: [{ status: 429, error: "Held", headers }] }));
    const limited = (await buffer()) as BufferRateLimitError;
    expect(limited).toBeInstanceOf(BufferRateLimitError);
    expect([limited.status, limited.message, limited.headers]).toEqual([429, "Held", headers]);

    ingestAnswers(Response.json({ results: [{ status: 501, error: "Not here" }] }));
    const notSupported = (await buffer()) as BufferResponseError;
    expect([notSupported.status, notSupported.headers]).toEqual([
      501,
      { "x-should-retry": "false" },
    ]);

    // A per-request status nothing on ingest should send is still the server's problem.
    ingestAnswers(Response.json({ results: [{ status: 400, error: "?" }] }));
    expect(((await buffer()) as BufferResponseError).status).toBe(503);
  });

  it("resolves when ingest stores the items", async () => {
    ingestAnswers(Response.json({ results: [{ status: 202 }] }));
    expect(await buffer()).toBeUndefined();
  });

  // Catches: the ingest secret header resent to another server when the ingest origin redirects.
  it("doesn't follow a redirect from the ingest origin", async () => {
    const secretsSeen: (string | undefined)[] = [];
    const elsewhere = await listen((req, res) => {
      secretsSeen.push(req.headers[BUFFER_INGEST_SECRET_HEADER] as string | undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ status: 202 }] }));
    });
    const ingest = await listen((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.origin}/internal/buffer/items` });
      res.end();
    });
    try {
      H.env.BUFFERED_TASKS_ROLE = "api";
      H.env.BUFFERED_TASKS_INGEST_ORIGIN = ingest.origin;
      const error = await bufferItems({
        taskId: "report",
        environment: { id: "env_1" } as never,
        config: { maxItems: 100, maxDelay: "5s" },
        items: [{ payload: 1, options: { bufferKey: "user_1" } }],
      }).catch((e: unknown) => e);
      expect((error as BufferResponseError).status).toBe(503);
      expect(secretsSeen).toEqual([]);
    } finally {
      await Promise.all([elsewhere.close(), ingest.close()]);
    }
  });
});

// Catches: a manifest that skipped the SDK's check keeping items in the store for days.
it("refuses a buffer maxDelay outside 1s to 15m", async () => {
  H.env.BUFFERED_TASKS_ROLE = "ingest";
  for (const maxDelay of ["16m", "30d", "0s"]) {
    const error = await bufferItems({
      taskId: "report",
      environment: { id: "env_1" } as never,
      config: { maxItems: 100, maxDelay },
      items: [{ payload: 1 }],
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceValidationError);
    expect((error as ServiceValidationError).message).toContain("from 1s to 15m");
  }
  for (const maxDelay of ["1s", "15m"]) {
    await bufferItems({
      taskId: "report",
      environment: { id: "env_1" } as never,
      config: { maxItems: 100, maxDelay },
      items: [{ payload: 1 }],
    });
  }
});

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("ingest endpoint", () => {
  async function post(body: unknown, secret = SECRET) {
    const { action } = await import("~/routes/internal.buffer.items");
    return action({
      request: new Request("http://ingest.internal/internal/buffer/items", {
        method: "POST",
        headers: { [BUFFER_INGEST_SECRET_HEADER]: secret },
        body: JSON.stringify(body),
      }),
    } as never);
  }

  const one = (n = 1) => ({
    items: Array.from({ length: n }, () => ({
      envId: "env_1",
      task: "report",
      bufferKey: "",
      data: "1",
      dataType: "application/json",
      maxItems: 100,
      maxDelayMs: 5000,
    })),
  });

  it("is hidden on servers that aren't ingest and refuses a wrong secret", async () => {
    H.env.BUFFERED_TASKS_ROLE = "api";
    expect((await post({ requests: [one()] })).status).toBe(404);
    H.env.BUFFERED_TASKS_ROLE = "ingest";
    expect((await post({ requests: [one()] }, "wrong-secret!")).status).toBe(401);
    expect((await post({ requests: [] })).status).toBe(400);
  });

  // Catches: one request's refusal failing the others in the same forward, or a refusal losing
  // the status and headers the caller needs to back off.
  it("answers each forwarded request with its own status, message and headers", async () => {
    H.env.BUFFERED_TASKS_ROLE = "ingest";
    const results = async () => (await (await post({ requests: [one(), one(2)] })).json()).results;

    expect(await results()).toEqual([{ status: 202 }, { status: 202 }]);

    H.over = { cap: "windows", limit: 10_000 };
    const [held] = await results();
    expect(held.status).toBe(429);
    expect(held.error).toContain("10,000 buffered open windows");
    expect(held.headers["x-ratelimit-remaining"]).toBe("0");
    expect(Number(held.headers["x-ratelimit-reset"])).toBeGreaterThan(Date.now());
    H.over = undefined;

    H.storeCheck = async () => {
      throw unsupported();
    };
    const [notSupported] = await results();
    expect([notSupported.status, notSupported.headers]).toEqual([
      501,
      { "x-should-retry": "false" },
    ]);
    H.storeCheck = async () => {};

    H.append = async () => {
      throw new Error("socket hang up");
    };
    const [failed] = await results();
    expect(failed).toEqual({ status: 503, error: "Buffered trigger could not be stored" });
  });
});

describe("buffer route", () => {
  async function call(error: unknown) {
    H.taskItems = async () => {
      throw error;
    };
    await import("~/routes/api.v1.tasks.$taskId.buffer");
    const response = await H.handler!({
      params: { taskId: "report" },
      body: { items: [{ payload: 1 }, { payload: 2 }] },
      request: new Request("http://localhost/api/v1/tasks/report/buffer", { method: "POST" }),
      authentication: {
        type: "PRIVATE",
        environment: { id: "env_1", organization: { featureFlags: {} } },
      },
    });
    return { response, body: await response.json() };
  }

  // Catches: a refusal losing the headers that tell the SDK whether and when to retry.
  it("answers each refusal with its status and retry headers", async () => {
    const unavailable = await call(bufferUnavailableError());
    expect(unavailable.response.status).toBe(503);
    expect(unavailable.response.headers.get("retry-after")).toBe("2");
    expect(unavailable.body.error).toContain("Retry");

    const notSupported = await call(unsupported());
    expect(notSupported.response.status).toBe(501);
    expect(notSupported.response.headers.get("x-should-retry")).toBe("false");

    const limited = await call(new BufferRateLimitError({ "x-ratelimit-reset": "1" }));
    expect(limited.response.status).toBe(429);
    expect(limited.response.headers.get("x-ratelimit-reset")).toBe("1");
    expect(limited.body.error).toContain("Retry after");

    const invalid = await call(new ServiceValidationError("item 1: too many tags", 400));
    expect([invalid.response.status, invalid.body.error]).toEqual([400, "item 1: too many tags"]);

    const unexpected = await call(new Error("ECONNRESET 10.0.0.12:6379"));
    expect(unexpected.response.status).toBe(500);
    expect(unexpected.body.error).not.toContain("ECONNRESET");
  });
});

// Catches: over 1,000 items answered with zod's generic "Too big" instead of what to do.
it("tells a caller with over 1,000 items to split them", async () => {
  const { BufferRequestBody } = await import("@trigger.dev/core/v3");
  const { fromZodError } = await import("zod-validation-error");
  const parsed = BufferRequestBody.safeParse({
    items: Array.from({ length: 1001 }, (_, i) => ({ payload: i })),
  });
  expect(parsed.success).toBe(false);
  // The route builder answers 400 with exactly this string.
  expect(fromZodError(parsed.error!).toString()).toContain(
    "A buffer request takes up to 1000 items. Split the items over several requests."
  );
});

// Catches: a request whose later WAL write fails leaving the items already stored uncounted, so
// repeating it bypasses the held caps while they wait to run.
it("counts the items a part-failed request stored against the held caps", async () => {
  H.append = async (item) => {
    if (item?.data === "2") throw bufferUnavailableError();
  };
  const item = (data: string) => ({
    envId: "env_1",
    task: "report",
    bufferKey: "",
    data,
    dataType: "application/json",
    maxItems: 100,
    maxDelayMs: 5000,
  });
  await expect(ingestBufferedItems([item("1"), item("2")])).rejects.toMatchObject({ status: 503 });
  expect(H.accepted).toBe(1);
});
