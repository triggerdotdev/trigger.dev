import { BUFFER_ENVELOPE_PACKET_TYPE } from "@trigger.dev/core/v3";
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
  findEnvironmentById: async (id: string) => ({ id, organization: {} }),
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
