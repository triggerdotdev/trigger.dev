import { BUFFER_ENVELOPE_PACKET_TYPE } from "@trigger.dev/core/v3";
import { parse, stringify } from "superjson";
import { Prisma } from "@trigger.dev/database";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { triggerCall, failedCall, findRun, currentConfig } = vi.hoisted(() => ({
  triggerCall: vi.fn(),
  failedCall: vi.fn(),
  findRun: vi.fn(),
  currentConfig: vi.fn(),
}));

vi.mock("~/env.server", () => ({ env: { ENCRYPTION_KEY: "a".repeat(32) } }));
vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
  runOpsNewPrisma: {},
  runOpsLegacyPrisma: {},
}));
vi.mock("~/v3/runEngine.server", () => ({ engine: {} }));
vi.mock("~/v3/runStore.server", () => ({ runStore: { findRun } }));
vi.mock("~/models/runtimeEnvironment.server", () => ({
  findEnvironmentById: async (id: string) => ({
    id,
    slug: "prod",
    project: { externalRef: "proj_1" },
    organization: {},
  }),
}));
vi.mock("~/v3/eventRepository/index.server", () => ({
  withoutRunDebugLogs: (fn: () => unknown) => fn(),
}));
vi.mock("~/v3/services/triggerTask.server", async () => ({
  OutOfEntitlementError: (await import("~/v3/outOfEntitlementError.server")).OutOfEntitlementError,
  TriggerTaskService: class {
    call = triggerCall;
  },
}));
vi.mock("~/v3/buffer/bufferTaskItems.server", () => ({ currentBufferConfig: currentConfig }));
vi.mock("~/runEngine/services/triggerFailedTask.server", () => ({
  TriggerFailedTaskService: class {
    call = failedCall;
  },
}));

import type { BufferItem } from "~/v3/buffer/bufferItem.server";
import type { LoggedWindow } from "~/v3/buffer/bufferShard.server";
import { BufferWindowTrigger, bufferKeyHash } from "~/v3/buffer/bufferWindowTrigger.server";
import { env } from "~/env.server";
import { prisma } from "~/db.server";
import { createHash } from "node:crypto";
import { OutOfEntitlementError } from "~/v3/outOfEntitlementError.server";
import { QueueSizeLimitExceededError, ServiceValidationError } from "~/v3/services/common.server";
import { ReplayTaskRunService } from "~/v3/services/replayTaskRun.server";
import { isBufferedWindowRun, windowReplay } from "~/v3/buffer/replayWindowPayload";

const item = (n: number, extra: Partial<BufferItem> = {}): BufferItem => ({
  envId: "env",
  task: "t",
  bufferKey: "",
  data: JSON.stringify({ n }),
  dataType: "application/json",
  at: 1,
  maxItems: 10,
  maxDelayMs: 1_000,
  ...extra,
});

const window = (items: BufferItem[]) =>
  ({
    id: "w1",
    envId: "env",
    task: "t",
    bufferKey: "",
    items: items.map((it, i) => ({ item: it, ref: ["w", 1, i] })),
    firstAt: 1,
    deadline: 1_001,
    closedAt: 1_001,
    closeReason: "time",
  }) as unknown as LoggedWindow;

const memo = (<T>(_key: string, fn: () => Promise<T>) => fn()) as never;

beforeEach(() => {
  triggerCall.mockReset();
  failedCall.mockReset();
  findRun.mockReset();
  currentConfig.mockReset();
  currentConfig.mockResolvedValue({ buffer: { maxItems: 10, maxDelayMs: 1_000 } });
});

describe("BufferWindowTrigger failures", () => {
  // Catches: a window that can never run (no entitlement, a 4xx) retried forever or dropped,
  // instead of becoming a failed run that holds every item for a replay.
  it.each([
    ["out of entitlement", new OutOfEntitlementError()],
    ["a 4xx", new ServiceValidationError("version can't run", 400)],
    // Catches: a NUL in an item's region (Postgres 22021 at the worker group lookup) retried forever.
    [
      "a NUL Postgres refused",
      new Prisma.PrismaClientUnknownRequestError(
        'ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "22021", message: "invalid byte sequence for encoding \\"UTF8\\": 0x00" }) })',
        { clientVersion: "6.14.0" }
      ),
    ],
    [
      "a lone surrogate the query engine refused",
      new Prisma.PrismaClientKnownRequestError(
        "lone leading surrogate in hex escape at line 1 column 456",
        { code: "InvalidArg", clientVersion: "6.14.0" }
      ),
    ],
  ])("creates a pre-failed run with the envelope on %s", async (_name, error) => {
    triggerCall.mockRejectedValue(error);
    failedCall.mockResolvedValue("run_failed");

    const done = await new BufferWindowTrigger().trigger(window([item(1), item(2)]), true, memo);

    expect(done).toBe(true);
    expect(failedCall).toHaveBeenCalledOnce();
    const args = failedCall.mock.calls[0]![0];
    expect(args.payloadType).toBe(BUFFER_ENVELOPE_PACKET_TYPE);
    expect(JSON.parse(args.payload).items).toEqual([
      { data: JSON.stringify({ n: 1 }), dataType: "application/json" },
      { data: JSON.stringify({ n: 2 }), dataType: "application/json" },
    ]);
  });

  // Catches: a transient failure (full queue, 429, 5xx) turned into a failed run.
  it.each([
    ["a full queue", new QueueSizeLimitExceededError("full", 10)],
    ["a 429", new ServiceValidationError("slow down", 429)],
    ["a 5xx", new ServiceValidationError("upload failed", 500)],
    ["an unknown error", new Error("boom")],
  ])("retries later on %s", async (_name, error) => {
    triggerCall.mockRejectedValue(error);

    expect(await new BufferWindowTrigger().trigger(window([item(1)]), true, memo)).toBe(false);
    expect(failedCall).not.toHaveBeenCalled();
  });
});

describe("BufferWindowTrigger task changed", () => {
  // Catches: a deploy that made a buffered task a regular one before its window ran handing the
  // regular task the window's envelope as its payload.
  it("creates a failed run when the task isn't buffered any more", async () => {
    currentConfig.mockResolvedValue({ buffer: null });
    failedCall.mockResolvedValue("run_failed");

    expect(await new BufferWindowTrigger().trigger(window([item(1)]), true, memo)).toBe(true);
    expect(triggerCall).not.toHaveBeenCalled();
    expect(failedCall.mock.calls[0]![0].errorMessage).toContain("isn't a buffered task");
  });

  // Catches: a window whose task a deploy removed triggered anyway, so its run waits for a version
  // that never comes instead of holding the items as a failed run.
  it("creates a failed run when the task isn't in the current version", async () => {
    currentConfig.mockResolvedValue(null);
    failedCall.mockResolvedValue("run_failed");

    expect(await new BufferWindowTrigger().trigger(window([item(1)]), true, memo)).toBe(true);
    expect(currentConfig).toHaveBeenLastCalledWith(expect.anything(), "t", prisma);
    expect(triggerCall).not.toHaveBeenCalled();
    expect(failedCall.mock.calls[0]![0].errorMessage).toContain("isn't in its environment's");
  });

  // Catches: a window's failed run created without its items' tags, so filtering runs by a tag
  // (and a replay of that run) missed the window.
  it("gives the failed run the window's merged tags, up to 10", async () => {
    currentConfig.mockResolvedValue(null);
    failedCall.mockResolvedValue("run_cmx1iyljc00009nqh1n09qdhv");
    const tags = (from: number) => Array.from({ length: 7 }, (_, i) => `t${from + i}`);

    const w = window([item(1, { tags: tags(0) }), item(2, { tags: tags(5) }), item(3)]);
    expect(await new BufferWindowTrigger().trigger(w, true, memo)).toBe(true);
    expect(failedCall.mock.calls[0]![0].tags).toEqual([
      "t0",
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "t6",
      "t7",
      "t8",
      "t9",
    ]);
  });

  // Catches: blank tags (which triggers drop) using up the failed run's 10 tag slots.
  it("drops blank and NUL tags before the cap", async () => {
    currentConfig.mockResolvedValue(null);
    failedCall.mockResolvedValue("run_cmx1iyljc00009nqh1n09qdhv");
    const blanks = Array.from({ length: 10 }, (_, i) => " ".repeat(i));

    const w = window([item(1, { tags: [...blanks, "a\0b", "a"] })]);
    expect(await new BufferWindowTrigger().trigger(w, true, memo)).toBe(true);
    expect(failedCall.mock.calls[0]![0].tags).toEqual(["a"]);
  });

  // Catches: a tag with an unpaired surrogate kept on the failed run, so its write failed on the
  // same tag as the run's and the window never became replayable.
  it("drops unpaired-surrogate tags from the run and the failed run", async () => {
    triggerCall.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        "lone leading surrogate in hex escape at line 1 column 456",
        { code: "InvalidArg", clientVersion: "6.14.0" }
      )
    );
    failedCall.mockResolvedValue("run_failed");

    const w = window([item(1, { tags: ["ok", "bad\uD800"] })]);
    expect(await new BufferWindowTrigger().trigger(w, true, memo)).toBe(true);
    expect(triggerCall.mock.calls[0]![2].options.tags).toEqual(["ok"]);
    const args = failedCall.mock.calls[0]![0];
    expect(args.tags).toEqual(["ok"]);
    expect(JSON.parse(args.payload).items).toEqual([
      { data: JSON.stringify({ n: 1 }), dataType: "application/json" },
    ]);
  });

  // Catches: a stale cache after a rollback that made the task buffered again failing the window.
  it("runs the window when the primary database says the task is buffered", async () => {
    currentConfig
      .mockResolvedValueOnce({ buffer: null })
      .mockResolvedValueOnce({ buffer: { maxItems: 10, maxDelayMs: 1_000 } });
    triggerCall.mockResolvedValue({ run: { friendlyId: "run_1" } });

    expect(await new BufferWindowTrigger().trigger(window([item(1)]), true, memo)).toBe(true);
    expect(currentConfig).toHaveBeenLastCalledWith(expect.anything(), "t", prisma);
    expect(triggerCall).toHaveBeenCalledOnce();
    expect(failedCall).not.toHaveBeenCalled();
  });
});

describe("BufferWindowTrigger deadline", () => {
  // Catches: a stalled envelope upload holding its slot of the consumer's trigger pool until TCP
  // gave up, so a few stalled tenants stopped every environment's windows.
  it("gives up past its deadline and retries later", async () => {
    triggerCall.mockImplementation(() => new Promise(() => {}));

    const started = Date.now();
    expect(await new BufferWindowTrigger(50).trigger(window([item(1)]), true, memo)).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failedCall).not.toHaveBeenCalled();
  });
});

describe("BufferWindowTrigger overdue calls", () => {
  // Catches: a retry starting another envelope upload for a window whose timed-out call is still
  // running, and timed-out calls piling up past the consumer's trigger pool.
  it("waits for a window's earlier call, and stops at the overdue cap", async () => {
    let finish!: () => void;
    triggerCall.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ run: { friendlyId: "run_1" } })))
    );
    const trigger = new BufferWindowTrigger(20, 1);
    expect(await trigger.trigger(window([item(1)]), true, memo)).toBe(false);

    triggerCall.mockResolvedValue({ run: { friendlyId: "run_2" } });
    expect(await trigger.trigger(window([item(1)]), false, memo)).toBe(false);
    const other = { ...window([item(2)]), id: "w2" } as LoggedWindow;
    expect(await trigger.trigger(other, true, memo)).toBe(false);
    expect(triggerCall).toHaveBeenCalledOnce();
    expect(findRun).not.toHaveBeenCalled();
    // The consumer skips busy windows instead of counting them as failures.
    expect(trigger.saturated).toBe(true);
    expect(trigger.busy("w2")).toBe(true);

    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(trigger.busy("w1")).toBe(false);
    expect(await trigger.trigger(other, true, memo)).toBe(true);
    expect(triggerCall).toHaveBeenCalledTimes(2);
  });
});

describe("BufferWindowTrigger test flag", () => {
  // Catches: windows sent from the dashboard test page not showing as test runs.
  it("runs as a test run only when every item is a test item", async () => {
    triggerCall.mockResolvedValue({ run: { friendlyId: "run_1" } });
    const trigger = new BufferWindowTrigger();

    await trigger.trigger(window([item(1, { test: true }), item(2, { test: true })]), true, memo);
    await trigger.trigger(window([item(1, { test: true }), item(2)]), true, memo);

    expect(triggerCall.mock.calls[0]![2].options.test).toBe(true);
    expect(triggerCall.mock.calls[1]![2].options.test).toBeUndefined();
    // Catches: a window run getting the dev default TTL and expiring with its items acknowledged.
    expect(triggerCall.mock.calls[0]![2].options.ttl).toBe(0);
  });
});

describe("BufferWindowTrigger annotation", () => {
  // Catches: a window rebuilt from the log after a takeover recording its item count as its limit.
  it("records the items' configured limit, not the window's item count", async () => {
    triggerCall.mockResolvedValue({ run: { friendlyId: "run_1" } });
    const recovered = { ...window([item(1), item(2)]), maxItems: 2 } as LoggedWindow;

    await new BufferWindowTrigger().trigger(recovered, true, memo);

    expect(triggerCall.mock.calls[0]![3].bufferAnnotation.maxItems).toBe(10);
  });
});

describe("Window idempotency", () => {
  // Catches: a retried window whose run already exists (an earlier attempt passed its deadline, or
  // the previous owner stopped before logging it) triggering again, where a FAILED or EXPIRED run
  // has its key cleared by a plain trigger and the window's items run a second time.
  it("counts any run with the window's key as done on a retry, without triggering", async () => {
    findRun.mockResolvedValue({ friendlyId: "run_failed" });
    triggerCall.mockClear();
    const trigger = new BufferWindowTrigger();

    expect(await trigger.trigger(window([item(1)]), false, memo)).toBe(true);
    expect(findRun).toHaveBeenCalledWith(
      expect.objectContaining({
        taskIdentifier: "t",
        idempotencyKey: expect.stringMatching(/^buffer:/),
      }),
      expect.anything(),
      expect.anything()
    );
    expect(triggerCall).not.toHaveBeenCalled();

    // A window's first attempt can't have a run yet: no lookup.
    findRun.mockClear();
    triggerCall.mockResolvedValue({ run: { friendlyId: "run_1" } });
    expect(await trigger.trigger(window([item(1)]), true, memo)).toBe(true);
    expect(findRun).not.toHaveBeenCalled();
    expect(triggerCall).toHaveBeenCalledOnce();
  });
});

describe("Replaying a window run", () => {
  const replayPacket = async (run: object, payload?: string) =>
    (await windowReplay({ annotations: null, ...run } as any, { payload }))!.payload;

  // Catches: an offloaded envelope's store path relabelled as an envelope, so the replay got the
  // path as its payload and reading the run 500'd.
  it("keeps an offloaded envelope as a store reference", async () => {
    const packet = await replayPacket({
      payload: "run_1/payload.json",
      payloadType: "application/store",
      annotations: { buffer: { itemCount: 2, closeReason: "count", firstItemAt: 1, closedAt: 2 } },
    });
    expect(packet).toEqual({ data: "run_1/payload.json", dataType: "application/store" });
  });

  it("keeps an inline envelope as is", async () => {
    const envelope = JSON.stringify({ items: [] });
    const packet = await replayPacket({
      payload: envelope,
      payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
    });
    expect(packet).toEqual({ data: envelope, dataType: BUFFER_ENVELOPE_PACKET_TYPE });
  });

  // An edited payload is the items array; it becomes a fresh envelope (the trigger offloads it
  // again if it's large), whatever the source run's payload was.
  it("turns an edited array into a fresh envelope for an offloaded window", async () => {
    const packet = await replayPacket(
      {
        payload: "run_1/payload.json",
        payloadType: "application/store",
        annotations: {
          buffer: { itemCount: 2, closeReason: "count", firstItemAt: 1, closedAt: 2 },
        },
      },
      JSON.stringify([{ a: 1 }])
    );
    expect(packet.dataType).toBe(BUFFER_ENVELOPE_PACKET_TYPE);
    expect(JSON.parse(packet.data!)).toEqual({
      items: [{ data: JSON.stringify({ a: 1 }), dataType: "application/json" }],
    });
  });

  // Catches: a superjson override with a reserved key or a deeply nested item threw superjson's own
  // error, which the replay route logged as an unexpected failure instead of answering 400.
  it("rejects an edited superjson item superjson can't serialize with a 400", async () => {
    const deepItem = '{"a":'.repeat(3_500) + "{}" + "}".repeat(3_500);
    for (const items of ['[{"constructor":"x"}]', `[${deepItem}]`]) {
      const error = await windowReplay(
        { payload: "{}", payloadType: BUFFER_ENVELOPE_PACKET_TYPE, annotations: null },
        { payload: `{"json":${items}}`, payloadType: "application/super+json" }
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ServiceValidationError);
      expect(error).toMatchObject({
        status: 400,
        message:
          "Payload could not be serialized: it is too deeply nested or uses a reserved key (constructor, prototype, __proto__)",
      });
    }
  });

  it("leaves a run of any other task alone", async () => {
    expect(
      await windowReplay(
        { payload: "{}", payloadType: "application/json", annotations: null },
        { payload: "[1]" }
      )
    ).toBeUndefined();
  });
});

describe("A window run's replay annotation", () => {
  const item = (n: number) => ({ data: JSON.stringify(n), dataType: "application/json" });
  const replay = async (annotations: unknown, payload?: string) => {
    triggerCall.mockResolvedValue({ run: { friendlyId: "run_replay" } });
    const prisma = {
      runtimeEnvironment: {
        findFirstOrThrow: async () => ({
          id: "env_1",
          type: "PRODUCTION",
          slug: "prod",
          project: { externalRef: "proj_1" },
        }),
      },
      taskQueue: { findFirst: async () => null },
    };
    await new ReplayTaskRunService(prisma as any, prisma as any).call(
      {
        id: "run_1",
        friendlyId: "run_1",
        runtimeEnvironmentId: "env_1",
        taskIdentifier: "window-task",
        payload: JSON.stringify({ items: [item(1), item(2)] }),
        payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
        annotations,
        runTags: [],
        engine: "V2",
        workerQueue: "main",
      } as any,
      { payload }
    );
    const options = triggerCall.mock.calls.at(-1)![3];
    expect(options.customIcon).toBe("buffered");
    expect(triggerCall.mock.calls.at(-1)![2].options.ttl).toBe(0);
    return options.bufferAnnotation;
  };

  // Catches: an edited one-item replay of a two-item window reporting `itemCount` 2.
  it("counts the items of an edited replay", async () => {
    const source = { itemCount: 2, closeReason: "count", firstItemAt: 1, closedAt: 2 };
    expect(await replay({ buffer: source }, JSON.stringify([1]))).toEqual({
      ...source,
      itemCount: 1,
    });
  });

  // Catches: a window that failed before its run existed (no annotation) replaying with
  // no annotation, so its replay had no annotation either, and once that replay's envelope
  // was offloaded, nothing marked it as a window run.
  it("gives a replay of a failed window an annotation", async () => {
    expect(await replay(null)).toMatchObject({ itemCount: 2, closeReason: "direct" });
  });
});

describe("Replaying a window run from the dashboard", () => {
  const when = new Date("2026-01-02T03:04:05Z");
  const source = {
    payload: JSON.stringify({
      items: [
        { data: stringify({ when, n: 1 }), dataType: "application/super+json" },
        { data: JSON.stringify({ n: 2 }), dataType: "application/json" },
      ],
    }),
    payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
    annotations: null,
  };

  // The dialog sends no payload when the items weren't edited.
  it("keeps every item's typed packet when the items weren't edited", async () => {
    const packet = (await windowReplay(source, {}))!.payload;
    expect(packet).toEqual({ data: source.payload, dataType: BUFFER_ENVELOPE_PACKET_TYPE });
  });

  it("sends edited items as plain JSON, so a Date arrives as its JSON string", async () => {
    const packet = (await windowReplay(source, {
      payload: JSON.stringify([{ when: when.toISOString(), n: 10 }, { n: 2 }]),
    }))!.payload;
    const items = JSON.parse(packet.data!).items as { data: string; dataType: string }[];
    expect(items).toEqual([
      { data: JSON.stringify({ when: when.toISOString(), n: 10 }), dataType: "application/json" },
      { data: JSON.stringify({ n: 2 }), dataType: "application/json" },
    ]);
  });
});

describe("Replaying a window run from the SDK", () => {
  // Catches: runs.replay sending the edited items as superjson (`{"json":[...]}`), refused as
  // "not an array of items", so a window run could only be replayed from the dashboard.
  it("turns a superjson array into an envelope of superjson items", async () => {
    const when = new Date("2026-01-02T03:04:05Z");
    const packet = (await windowReplay(
      {
        payload: JSON.stringify({ items: [] }),
        payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
        annotations: null,
      },
      { payload: stringify([{ when }, "two"]), payloadType: "application/super+json" }
    ))!.payload;
    expect(packet.dataType).toBe(BUFFER_ENVELOPE_PACKET_TYPE);
    const items = JSON.parse(packet.data!).items as { data: string; dataType: string }[];
    expect(items.map((item) => item.dataType)).toEqual([
      "application/super+json",
      "application/super+json",
    ]);
    expect(items.map((item) => parse(item.data))).toEqual([{ when }, "two"]);
  });
});

describe("buffer.key_hash", () => {
  // Catches: a guessable buffer key (a user id, an email) recovered from a span by hashing
  // candidates, which an unkeyed hash allows.
  it("is a 16 hex HMAC under the server's encryption key, not a plain hash", () => {
    const hash = bufferKeyHash("user@example.com");
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(bufferKeyHash("user@example.com")).toBe(hash);
    expect(hash).not.toBe(
      createHash("sha256").update("user@example.com").digest("hex").slice(0, 16)
    );
    const key = env.ENCRYPTION_KEY;
    env.ENCRYPTION_KEY = "b".repeat(32);
    try {
      expect(bufferKeyHash("user@example.com")).not.toBe(hash);
    } finally {
      env.ENCRYPTION_KEY = key;
    }
  });
});

describe("Which runs show as buffered", () => {
  const window = { itemCount: 3, closeReason: "count" as const, firstItemAt: 1, closedAt: 2 };

  // Catches: a tasks.trigger() run of a buffered task (no buffer annotation, plain "task" trace
  // icon) showing the buffered icon in its run header, because the header read the task's kind.
  it("only window runs and their replays, the runs whose trace gets the buffered icon", () => {
    expect(isBufferedWindowRun({ taskKind: "BUFFERED", buffer: window } as any)).toBe(true);
    expect(
      isBufferedWindowRun({
        taskKind: "BUFFERED",
        buffer: { ...window, closeReason: "direct" },
      } as any)
    ).toBe(true);
    expect(isBufferedWindowRun({ taskKind: "BUFFERED" } as any)).toBe(false);
    expect(isBufferedWindowRun({ taskKind: "STANDARD" } as any)).toBe(false);
    expect(isBufferedWindowRun(undefined)).toBe(false);
  });
});
