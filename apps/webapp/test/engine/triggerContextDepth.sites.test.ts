// End to end at every place a trigger `context` is written, against a real Postgres and run engine:
// the direct trigger, a buffered trigger replayed by the drainer, and v1 and v2 batch items.
// TRIGGER_CONTEXT_MAX_DEPTH (123) was measured with these same sites: 123 levels save, 124 don't.
import { afterEach, describe, expect, onTestFinished, vi } from "vitest";

const H = vi.hoisted(() => ({
  service: undefined as any,
  prisma: undefined as any,
  runStore: undefined as any,
}));

vi.mock("~/db.server", async () => {
  const { Prisma } = await import("@trigger.dev/database");
  return {
    // Module-level clients (the v2 batch's pre-failed run writer reads through them) use the
    // test's database.
    prisma: new Proxy({}, { get: (_, key) => H.prisma[key] }),
    $replica: new Proxy({}, { get: (_, key) => H.prisma[key] }),
    runOpsNewPrisma: {},
    runOpsLegacyPrisma: {},
    runOpsNewReplicaClient: {},
    runOpsLegacyReplica: {},
    runOpsSplitReadEnabled: false,
    sqlDatabaseSchema: Prisma.sql([`public`]),
  };
});
vi.mock("~/v3/runOpsMigration/splitMode.server", () => ({ isSplitEnabled: async () => false }));
vi.mock("~/v3/runEngine.server", () => ({ engine: {} }));
// The idempotency lookup reads through the module-level run store: the test engine's.
vi.mock("~/v3/runStore.server", () => ({
  runStore: new Proxy(
    {},
    {
      get: (_, key) => {
        const value = H.runStore[key];
        return typeof value === "function" ? value.bind(H.runStore) : value;
      },
    }
  ),
}));
vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({
  controlPlaneResolver: { assertEnvExists: async () => undefined },
}));
vi.mock("~/v3/runOpsMigration/mintBatchFriendlyId.server", async () => {
  const { BatchId } = await import("@trigger.dev/core/v3/isomorphic");
  return {
    mintBatchFriendlyId: async () => BatchId.generate(),
    batchIdForMintKind: () => BatchId.generate(),
  };
});
vi.mock("~/v3/runOpsMigration/resolveRootResidency.server", () => ({
  rootResidency: { allowsRootBatch: async () => false, allowsRootRun: async () => false },
}));
vi.mock("~/v3/queueSizeLimits.server", () => ({
  guardQueueSizeLimitsForEnv: async () => ({ isWithinLimits: true }),
}));
vi.mock("~/v3/batchTriggerWorker.server", () => ({ batchTriggerWorker: { enqueue: vi.fn() } }));
vi.mock("~/v3/eventRepository/index.server", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  recordRunDebugLog: vi.fn(async () => ({ success: true })),
}));
vi.mock("~/v3/services/alerts/performTaskRunAlerts.server", () => ({
  PerformTaskRunAlertsService: { enqueue: vi.fn() },
}));
vi.mock("~/v3/services/triggerTask.server", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  TriggerTaskService: class {
    call(taskId: string, environment: unknown, body: unknown, options: unknown) {
      return H.service.call({ taskId, environment, body, options });
    }
  },
}));

import { containerTest } from "@internal/testcontainers";
import {
  TRIGGER_CONTEXT_MAX_DEPTH as LIMIT,
  isNestedDeeperThan,
} from "~/runEngine/concerns/triggerContextDepth.server";
import { logger } from "~/services/logger.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import {
  nestedArrays,
  nestedMixed,
  nestedObjects,
  setDepthCheckFlag,
  setupContextSites,
} from "./contextDepthSites";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const WOULD_REJECT = "Trigger context is nested deeper than the database accepts";

function wouldRejectLogs(warn: { mock: { calls: unknown[][] } }) {
  return warn.mock.calls
    .filter(([message]) => message === WOULD_REJECT)
    .map(([, fields]) => fields);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("trigger context depth, enforce", () => {
  // Catches: a limit below what the database saves, which would refuse contexts that work today.
  containerTest(
    "direct trigger: saves at the limit for every shape and refuses one level deeper",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      const shapes: Array<[string, (depth: number) => unknown]> = [
        ["arrays", nestedArrays],
        ["objects", nestedObjects],
        ["mixed", nestedMixed],
        ["string at depth", (d) => nestedArrays(d, "deep string")],
        ["null at depth", (d) => nestedArrays(d, null)],
      ];
      for (const [shape, build] of shapes) {
        for (const depth of [LIMIT - 1, LIMIT]) {
          const outcome = await sites.direct(build(depth));
          expect(outcome, `${shape} at ${depth}`).toMatchObject({ saved: true });
          const run = await prisma.taskRun.findFirstOrThrow({
            where: { friendlyId: (outcome as { runIds: string[] }).runIds[0] },
            select: { context: true },
          });
          expect(run.context).toEqual(build(depth));
        }
        const before = await prisma.taskRun.count();
        const rejected = await sites.direct(build(LIMIT + 1));
        expect(rejected, `${shape} at ${LIMIT + 1}`).toMatchObject({ saved: false });
        const error = (rejected as { error: unknown }).error;
        expect(error).toBeInstanceOf(ServiceValidationError);
        expect(error).toMatchObject({ message: "Context is too deeply nested", status: 400 });
        expect(await prisma.taskRun.count()).toBe(before);
      }
    }
  );

  // Catches: a buffered trigger with a too-deep context answered 200, then its run failed when
  // the drainer replayed it.
  containerTest(
    "buffered trigger: saves at the limit after the drain, refused before buffering above it",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      for (const depth of [LIMIT - 1, LIMIT]) {
        expect(await sites.mollifyAndDrain(nestedObjects(depth))).toMatchObject({ saved: true });
      }
      const rejected = await sites.mollifyAndDrain(nestedObjects(LIMIT + 1));
      expect(rejected).toMatchObject({ saved: false, accepted: false });
      expect((rejected as { error: unknown }).error).toMatchObject({
        message: "Context is too deeply nested",
        status: 400,
      });
      expect(await prisma.taskRun.count()).toBe(2);
    }
  );

  // Catches: a v1 batch answered 400 for a deep item but had already created the earlier items' runs.
  containerTest(
    "v1 batch: saves items at the limit, refuses a deeper item before creating anything",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      const saved = await sites.v1Batch([{ ok: 1 }, nestedArrays(LIMIT - 1), nestedMixed(LIMIT)]);
      expect(saved).toMatchObject({ saved: true });
      expect((saved as { runIds: string[] }).runIds).toHaveLength(3);

      const runs = await prisma.taskRun.count();
      const batches = await prisma.batchTaskRun.count();
      const rejected = await sites.v1Batch([{ ok: 1 }, nestedArrays(LIMIT + 1)]);
      expect((rejected as { error: unknown }).error).toMatchObject({
        message: "Item 1: context is too deeply nested",
        status: 400,
      });
      expect(await prisma.taskRun.count()).toBe(runs);
      expect(await prisma.batchTaskRun.count()).toBe(batches);
    }
  );

  // Catches: a v2 batch accepted a deep item and turned it into a SYSTEM_FAILURE run.
  containerTest(
    "v2 batch: saves items at the limit, refuses a deeper item before creating anything",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      const saved = await sites.v2Batch([{ ok: 1 }, nestedObjects(LIMIT - 1), nestedArrays(LIMIT)]);
      expect(saved).toMatchObject({ saved: true });

      const runs = await prisma.taskRun.count();
      const batches = await prisma.batchTaskRun.count();
      const rejected = await sites.v2Batch([{ ok: 1 }, nestedObjects(LIMIT + 1)]);
      expect((rejected as { error: unknown }).error).toMatchObject({
        message: "Item 1: context is too deeply nested",
        status: 400,
      });
      expect(await prisma.taskRun.count()).toBe(runs);
      expect(await prisma.batchTaskRun.count()).toBe(batches);
    }
  );
});

describe("trigger context depth, enforce never refuses a request that succeeds today", () => {
  const tooDeep = () => nestedArrays(LIMIT + 1);

  // Catches: enforce refusing a trigger whose idempotency key returns an existing run.
  containerTest("trigger with an existing idempotency key", async ({ prisma, redisOptions }) => {
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());
    await setDepthCheckFlag(prisma, "enforce");

    const first = await sites.direct({ ok: 1 }, { idempotencyKey: "same-key" });
    expect(first).toMatchObject({ saved: true });
    const cached = await sites.direct(tooDeep(), { idempotencyKey: "same-key" });
    expect(cached).toEqual(first);
    expect(await prisma.taskRun.count()).toBe(1);
  });

  // Catches: enforce refusing a debounced trigger that resolves to a pending run.
  containerTest(
    "trigger with the debounce key of a pending run",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      const debounce = { key: "same-debounce", delay: "1m" };
      const first = await sites.direct({ ok: 1 }, { debounce });
      expect(first).toMatchObject({ saved: true });
      expect(await sites.direct(tooDeep(), { debounce })).toEqual(first);

      // With no pending run, the database still refuses it, and that answers 400 as before.
      const fresh = await sites.direct(tooDeep(), { debounce: { ...debounce, key: "other" } });
      expect((fresh as { error: unknown }).error).toMatchObject({
        message: "Context is too deeply nested",
        status: 400,
      });
      expect(await prisma.taskRun.count()).toBe(1);
    }
  );

  // Catches: enforce refusing a v1 batch whose idempotency key returns an existing batch.
  containerTest("v1 batch with an existing idempotency key", async ({ prisma, redisOptions }) => {
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());
    await setDepthCheckFlag(prisma, "enforce");

    const first = await sites.v1Batch([{ ok: 1 }], { idempotencyKey: "same-batch" });
    expect(first).toMatchObject({ saved: true });
    const cached = await sites.v1Batch([tooDeep()], { idempotencyKey: "same-batch" });
    expect(cached).toEqual(first);
    expect(await prisma.batchTaskRun.count()).toBe(1);
  });

  // Catches: the walker counting an own "__proto__" key, which the database client drops, so a
  // context that saves today was refused.
  containerTest("context nested under a __proto__ key", async ({ prisma, redisOptions }) => {
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());
    await setDepthCheckFlag(prisma, "enforce");

    const context = JSON.parse(`{"__proto__":${JSON.stringify(nestedArrays(LIMIT))}}`);
    const outcome = await sites.direct(context);
    expect(outcome).toMatchObject({ saved: true });
    const run = await prisma.taskRun.findFirstOrThrow({ select: { context: true } });
    expect(run.context).toEqual({});
  });
});

// The database client writes some objects in its own way: it wraps a "$type" object in one more
// level and writes it as is, and drops an own "__proto__" key elsewhere. Contexts are parsed from
// JSON text, as the routes do, so "__proto__" is an own key.
describe("trigger context depth, objects the database client writes in its own way", () => {
  const deep = (depth: number) => JSON.stringify(nestedArrays(depth));
  const typed = (key: string, depth: number) => `{"$type":"x","${key}":${deep(depth)}}`;
  // A "$type" object hiding a deep subtree under "__proto__".
  const typedProto = () => JSON.parse(typed("__proto__", 130));

  // Catches: the walker disagreeing with the database on any of these, which either refuses a
  // context that saves today (enforce) or lets a refused one answer 500 instead of 400.
  containerTest(
    "the walker agrees with what the database saves, at each boundary",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      // Off, so only the database decides what saves, and the catch decides the answer.
      await setDepthCheckFlag(prisma, "off");

      const cases: Array<[string, boolean]> = [
        [deep(LIMIT), true],
        [deep(LIMIT + 1), false],
        [typed("a", LIMIT - 2), true],
        [typed("a", LIMIT - 1), false],
        [typed("__proto__", LIMIT - 2), true],
        [typed("__proto__", LIMIT - 1), false],
        [typed("__proto__", 130), false],
        [`{"a":${typed("__proto__", 130)}}`, false],
        [`{"$type":"x","a":${typed("b", LIMIT - 3)}}`, true],
        [`{"$type":"x","a":${typed("b", LIMIT - 2)}}`, false],
        [`{"__proto__":${deep(130)}}`, true],
      ];
      for (const [json, saves] of cases) {
        const label = json.replace(/\[{20,}/, (m) => `<${m.length} arrays>`).replace(/\]{20,}/, "");
        expect(isNestedDeeperThan(JSON.parse(json), LIMIT), label).toBe(!saves);
        const before = await prisma.taskRun.count();
        const outcome = await sites.direct(JSON.parse(json));
        if (saves) {
          expect(outcome, label).toMatchObject({ saved: true });
        } else {
          const error = (outcome as { error: unknown }).error;
          expect(error, label).toBeInstanceOf(ServiceValidationError);
          expect(error, label).toMatchObject({
            message: "Context is too deeply nested",
            status: 400,
          });
          expect(await prisma.taskRun.count(), label).toBe(before);
        }
      }
    }
  );

  // Catches: a "$type" object with a deep "__proto__" subtree answered 500 (the catch didn't blame
  // the context), in any mode.
  containerTest(
    "direct trigger: a deep subtree under a $type object answers 400 in every mode",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());

      for (const mode of [undefined, "off", "log", "enforce"]) {
        await setDepthCheckFlag(prisma, mode);
        const error = ((await sites.direct(typedProto())) as { error: unknown }).error;
        expect(error, String(mode)).toBeInstanceOf(ServiceValidationError);
        expect(error, String(mode)).toMatchObject({
          message: "Context is too deeply nested",
          status: 400,
        });
      }
      expect(await prisma.taskRun.count()).toBe(0);
    }
  );

  // Catches: enforce letting a "$type" object with a deep "__proto__" subtree through on the
  // paths it was built for, where it became a failed run or a half-created batch.
  containerTest(
    "enforce: buffered, v1 and v2 refuse it before creating anything",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, "enforce");

      const buffered = await sites.mollifyAndDrain(typedProto());
      expect(buffered).toMatchObject({ saved: false, accepted: false });
      expect((buffered as { error: unknown }).error).toMatchObject({
        message: "Context is too deeply nested",
        status: 400,
      });

      for (const [site, batch] of [
        ["v1", sites.v1Batch],
        ["v2", sites.v2Batch],
      ] as const) {
        const error = ((await batch([{ ok: 1 }, typedProto()])) as { error: unknown }).error;
        expect(error, site).toMatchObject({
          message: "Item 1: context is too deeply nested",
          status: 400,
        });
      }
      expect(await prisma.taskRun.count()).toBe(0);
      expect(await prisma.batchTaskRun.count()).toBe(0);
    }
  );

  // Catches: enforce refusing a "$type" object that saves today.
  containerTest("enforce: saves a $type object at the limit", async ({ prisma, redisOptions }) => {
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());
    await setDepthCheckFlag(prisma, "enforce");

    const stored = async (json: string) => {
      const outcome = await sites.direct(JSON.parse(json));
      expect(outcome, json.slice(0, 40)).toMatchObject({ saved: true });
      const run = await prisma.taskRun.findFirstOrThrow({
        where: { friendlyId: (outcome as { runIds: string[] }).runIds[0] },
        select: { context: true },
      });
      return run.context;
    };
    expect(await stored(typed("a", LIMIT - 2))).toEqual(JSON.parse(typed("a", LIMIT - 2)));
  });
});

// Contexts the database client fails on for reasons other than its depth limit. None of them
// saves today, so each answers 400 in every mode, and only after the create failed.
describe("trigger context, values the database client can't write", () => {
  // Built as text: JSON.stringify overflows on a few thousand levels too.
  const deep = (depth: number) => "[".repeat(depth) + "0" + "]".repeat(depth);
  const tag = `{"toStringTag":"[object Decimal]"}`;
  const MODES = [undefined, "off", "log", "enforce"];

  type Sites = Awaited<ReturnType<typeof setupContextSites>>["sites"];

  async function expectRefused(
    sites: Sites,
    prisma: Parameters<typeof setupContextSites>[0],
    cases: string[],
    message: string
  ) {
    for (const mode of MODES) {
      await setDepthCheckFlag(prisma, mode);
      for (const json of cases) {
        const label = `${String(mode)} ${json.slice(0, 60)}`;
        const outcome = await sites.direct(JSON.parse(json));
        const error = (outcome as { error: unknown }).error;
        expect(error, label).toBeInstanceOf(ServiceValidationError);
        expect(error, label).toMatchObject({ message, status: 400 });
      }
    }
    expect(await prisma.taskRun.count()).toBe(0);
  }

  async function storedContext(sites: Sites, json: string) {
    const outcome = await sites.direct(JSON.parse(json));
    expect(outcome, json.slice(0, 60)).toMatchObject({ saved: true });
    const run = await H.prisma.taskRun.findFirstOrThrow({
      where: { friendlyId: (outcome as { runIds: string[] }).runIds[0] },
      select: { context: true },
    });
    return run.context;
  }

  // Catches: a deep subtree under "__proto__" overflowed the client's serializer, which recurses
  // into it before dropping the key, and answered 500: the walk that blames the context skipped it.
  containerTest(
    "direct trigger: a deep __proto__ subtree that overflows the serializer answers 400",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());

      const chain = (depth: number) => `{"__proto__":`.repeat(depth) + "{}" + "}".repeat(depth);
      await expectRefused(
        sites,
        prisma,
        [`{"__proto__":${deep(5_000)}}`, chain(5_000)],
        "Context is too deeply nested"
      );

      // Below the overflow it saves, with the key dropped, and enforce doesn't refuse it.
      await setDepthCheckFlag(prisma, "enforce");
      expect(await storedContext(sites, `{"__proto__":${deep(2_000)}}`)).toEqual({});
    }
  );

  // Catches: an object with decimal.js's tag answered 500: the client takes it for a Decimal and
  // throws a TypeError. Its clone of the arguments does so at any depth, under "$type" too.
  containerTest(
    "direct trigger: an object with decimal.js's tag answers 400",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());

      await expectRefused(
        sites,
        prisma,
        [
          tag,
          `{"a":[1,${tag}]}`,
          `{"$type":"x","toStringTag":"[object Decimal]"}`,
          `{"$type":"x","a":${tag}}`,
          `{"k":{"$type":"x","a":${tag}}}`,
          `[{"$type":"x","a":${tag}}]`,
        ],
        "Context is not valid JSON for storage"
      );
    }
  );

  // Catches: a buffered trigger answered 500 when JSON.stringify overflowed on its context while
  // the snapshot was serialized; the direct trigger answers 400.
  containerTest(
    "buffered trigger: a deep __proto__ subtree that overflows serialization answers 400",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());

      for (const mode of MODES) {
        await setDepthCheckFlag(prisma, mode);
        const buffered = await sites.mollifyAndDrain(JSON.parse(`{"__proto__":${deep(20_000)}}`));
        expect(buffered, String(mode)).toMatchObject({ saved: false, accepted: false });
        expect((buffered as { error: unknown }).error, String(mode)).toMatchObject({
          message: "Context is too deeply nested",
          status: 400,
        });
      }
      expect(await prisma.taskRun.count()).toBe(0);
    }
  );
});

describe("trigger context depth, an invalid flag value", () => {
  // Catches: a stored value that isn't a mode turning enforce on, or turning the check off.
  containerTest("reads as log", async ({ prisma, redisOptions }) => {
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());

    for (const value of ["ENFORCE", "Enforce", "on", "", true, 1, { mode: "enforce" }]) {
      await setDepthCheckFlag(prisma, value);
      const warn = vi.spyOn(logger, "warn");
      // Enforce would refuse it before buffering; log accepts it.
      expect(
        await sites.mollifyAndDrain(nestedArrays(LIMIT + 1)),
        JSON.stringify(value)
      ).toMatchObject({ accepted: true });
      expect(wouldRejectLogs(warn), JSON.stringify(value)).toEqual([
        expect.objectContaining({ mode: "log" }),
      ]);
      warn.mockRestore();
    }
  });
});

describe("trigger context depth, log (the default)", () => {
  // Catches: log mode changing any outcome. Every site behaves as it did before the check, and
  // each would-reject is logged once, without the context.
  containerTest(
    "records would-rejects and changes no outcome",
    async ({ prisma, redisOptions }) => {
      const warn = vi.spyOn(logger, "warn");
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      // Unset: the default.
      await setDepthCheckFlag(prisma, undefined);

      // Direct: the database still refuses it, and that refusal answers 400 as before.
      const direct = await sites.direct(nestedArrays(LIMIT + 1));
      expect((direct as { error: unknown }).error).toMatchObject({
        message: "Context is too deeply nested",
        status: 400,
      });

      // Buffered: accepted, and the drainer's replay fails it, as before.
      expect(await sites.mollifyAndDrain(nestedArrays(LIMIT + 1))).toMatchObject({
        saved: false,
        accepted: true,
      });

      // v1 batch: the first item's run is created before the deep one fails, as before.
      const v1Runs = await prisma.taskRun.count();
      expect(await sites.v1Batch([{ ok: 1 }, nestedArrays(LIMIT + 1)])).toMatchObject({
        saved: false,
      });
      expect(await prisma.taskRun.count()).toBe(v1Runs + 1);

      // v2 batch: the deep item becomes a SYSTEM_FAILURE run, as before.
      const v2Runs = await prisma.taskRun.count();
      expect(await sites.v2Batch([{ ok: 1 }, nestedArrays(LIMIT + 1)])).toMatchObject({
        saved: false,
      });
      expect(await prisma.taskRun.count({ where: { status: "SYSTEM_FAILURE" } })).toBeGreaterThan(
        0
      );
      expect(await prisma.taskRun.count()).toBe(v2Runs + 2);

      const logs = wouldRejectLogs(warn);
      expect(logs.map((fields) => (fields as { source: string }).source)).toEqual([
        "trigger",
        "trigger",
        "batch",
        "batch",
      ]);
      for (const fields of logs) {
        expect(fields).toMatchObject({ mode: "log", limit: LIMIT });
        expect(JSON.stringify(fields)).not.toContain("[[");
      }

      // At the limit nothing is logged.
      warn.mockClear();
      expect(await sites.direct(nestedArrays(LIMIT))).toMatchObject({ saved: true });
      expect(wouldRejectLogs(warn)).toEqual([]);
    }
  );
});

describe("trigger context depth, off", () => {
  containerTest("logs nothing and changes no outcome", async ({ prisma, redisOptions }) => {
    const warn = vi.spyOn(logger, "warn");
    const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
    onTestFinished(() => engine.quit());
    await setDepthCheckFlag(prisma, "off");

    expect(await sites.direct(nestedArrays(LIMIT))).toMatchObject({ saved: true });
    const direct = await sites.direct(nestedArrays(LIMIT + 1));
    expect((direct as { error: unknown }).error).toMatchObject({ status: 400 });
    expect(wouldRejectLogs(warn)).toEqual([]);
  });
});

describe("trigger Prisma error mapping", () => {
  // Catches: a server-side stack overflow inside the engine call answered 400 "Context is too
  // deeply nested" for a trigger that sent no context.
  // Catches: the same stack overflow answered 400 when a shallow context was sent, or one at the
  // limit, which saves.
  // Catches: the same stack overflow answered 400 for a run that saved, because its context had a
  // "__proto__" subtree over the limit but far too shallow to overflow the serializer.
  containerTest(
    "only blames the context when it is deep enough to cause the error",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      await setDepthCheckFlag(prisma, undefined);
      engine.eventBus.on("runCreated", () => {
        throw new RangeError("Maximum call stack size exceeded");
      });

      const contexts = [
        undefined,
        {},
        nestedArrays(LIMIT - 2),
        nestedArrays(LIMIT),
        JSON.parse(`{"__proto__":${JSON.stringify(nestedArrays(200))}}`),
      ];
      for (const context of contexts) {
        const outcome = await sites.direct(context);
        const error = (outcome as { error: unknown }).error;
        expect(error).toBeInstanceOf(RangeError);
        expect(error).not.toBeInstanceOf(ServiceValidationError);
      }
      // The error came after each run was saved.
      expect(await prisma.taskRun.count()).toBe(contexts.length);
    }
  );
});

// Postgres refuses a NUL character in jsonb and text; the query engine refuses a lone UTF-16
// surrogate before any SQL. None of these ever save.
describe("trigger, text the database can't store", () => {
  const NUL = "\u0000";
  const LONE = "\ud800";
  const CONTEXT_MESSAGE = "Context is not valid JSON for storage";
  const TEXT_MESSAGE =
    "Request contains a NUL character or an unpaired surrogate, which can't be stored";

  // Catches: a NUL or a lone surrogate in the context, tags or concurrency key answered 500, and a
  // NUL logged "prisma infrastructure error" at error level: a fake database failure on demand.
  containerTest(
    "direct trigger and v1 batch item answer 400, write nothing and log at warn",
    async ({ prisma, redisOptions }) => {
      const { engine, sites } = await setupContextSites(prisma, redisOptions, H);
      onTestFinished(() => engine.quit());
      const error = vi.spyOn(logger, "error");
      const warn = vi.spyOn(logger, "warn");

      const cases: Array<[string, unknown, Record<string, unknown> | undefined, string]> = [
        ["context value NUL", { a: NUL }, undefined, CONTEXT_MESSAGE],
        ["context key NUL", { [NUL]: 1 }, undefined, CONTEXT_MESSAGE],
        ["context value lone high", { a: LONE }, undefined, CONTEXT_MESSAGE],
        ["context key lone low", { "\udc00": 1 }, undefined, CONTEXT_MESSAGE],
        ["tags NUL", {}, { tags: [`a${NUL}b`] }, TEXT_MESSAGE],
        ["tags lone", {}, { tags: [`a${LONE}b`] }, TEXT_MESSAGE],
        ["concurrencyKey NUL", {}, { concurrencyKey: `a${NUL}b` }, TEXT_MESSAGE],
        ["concurrencyKey lone", {}, { concurrencyKey: `a${LONE}b` }, TEXT_MESSAGE],
      ];
      for (const mode of [undefined, "enforce"]) {
        await setDepthCheckFlag(prisma, mode);
        for (const [label, context, options, message] of cases) {
          const outcome = await sites.direct(context, options);
          const refused = (outcome as { error: unknown }).error;
          expect(refused, `${mode} ${label}`).toBeInstanceOf(ServiceValidationError);
          expect(refused, `${mode} ${label}`).toMatchObject({ message, status: 400 });
        }
      }
      expect(await prisma.taskRun.count()).toBe(0);

      for (const [label, context] of cases.slice(0, 4)) {
        const outcome = await sites.v1Batch([{ ok: 1 }, context]);
        expect((outcome as { error: unknown }).error, label).toMatchObject({
          message: CONTEXT_MESSAGE,
          status: 400,
        });
      }

      const infraErrors = (spy: typeof error) =>
        spy.mock.calls.filter(([message]) => message === "prisma infrastructure error");
      expect(infraErrors(error)).toHaveLength(0);
      expect(infraErrors(warn).length).toBeGreaterThan(0);

      // A valid surrogate pair saves.
      const pair = await sites.direct({ a: "😀" }, { tags: ["😀"] });
      expect(pair).toMatchObject({ saved: true });
      const run = await prisma.taskRun.findFirstOrThrow({
        where: { friendlyId: (pair as { runIds: string[] }).runIds[0] },
        select: { context: true },
      });
      expect(run.context).toEqual({ a: "😀" });
    }
  );
});
