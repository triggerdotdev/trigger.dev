import { createRedisClient } from "@internal/redis";
import {
  MAX_INLINE_COMPLETION_OUTPUT_BYTES,
  RunEngine,
  StoreWaitpointCoordinator,
  WaitpointStoreCoordinator,
} from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import {
  containerTest,
  MinIOContainer,
  type StartedMinIOContainer,
  withCiResourceLimits,
} from "@internal/testcontainers";
import { createS2Container, type StartedS2Container } from "@internal/testcontainers/webapp";
import { trace } from "@opentelemetry/api";
import {
  decodeSessionRecordOutput,
  encodeSessionRecordOutput,
  SESSION_RECORD_OUTPUT_TYPE,
  type SessionRecordRef,
} from "@trigger.dev/core/v3";
import { parseWaitpointId, RunId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { Redis, type RedisOptions } from "ioredis";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { createWaitpointStoreEnabledResolver } from "~/v3/utils/waitpointStoreEnabled.server";
import { createOrganizationFlagsReader } from "~/v3/utils/organizationFlags.server";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// test/setup.ts replaces the app engine singleton with a no-op. Load the real module instead; it
// resolves `engine` through the production singleton registry, seeded below with a real engine.
vi.doUnmock("~/v3/runEngine.server");

const addressingKey = "chat-session-1";
const io = "in" as const;

// Server-originated appends go to a real S2 (s2-lite), and oversized outputs to a real object
// store (MinIO), both configured the way a deployment is.
let s2: StartedS2Container;
let minio: StartedMinIOContainer;
beforeAll(async () => {
  [s2, minio] = await Promise.all([
    createS2Container(),
    withCiResourceLimits(new MinIOContainer()).start(),
  ]);
  const objectStore = minio.getConnectionConfig();
  Object.assign(process.env, {
    REALTIME_STREAMS_S2_ENDPOINT: `${s2.endpoint}/v1`,
    REALTIME_STREAMS_S2_BASIN: s2.basin,
    REALTIME_STREAMS_S2_SKIP_ACCESS_TOKENS: "true",
    REALTIME_STREAMS_S2_WAIT_SECONDS: "0",
    OBJECT_STORE_BASE_URL: objectStore.baseUrl,
    OBJECT_STORE_BUCKET: "packets",
    OBJECT_STORE_ACCESS_KEY_ID: objectStore.accessKeyId,
    OBJECT_STORE_SECRET_ACCESS_KEY: objectStore.secretAccessKey,
    OBJECT_STORE_REGION: objectStore.region,
  });
});
afterAll(async () => {
  await Promise.all([s2?.container.stop(), minio?.stop()]);
});

/**
 * How the waiter is registered: `raw` as every SDK before the opt-in does (and as a pod that
 * predates it stores every waiter), `record` with `outputFormat: "record"`, `sidecar-only` as an
 * opt-in left behind after an older pod drained its waiter.
 */
type Registration = "raw" | "record" | "sidecar-only";

async function setup(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  storeEnabled: boolean,
  registration: Registration = "raw"
) {
  // Match production, where migration 20260705230000 dropped this FK for native waitpoint ids.
  await prisma.$executeRawUnsafe(
    'ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"'
  );
  // The store has its own Redis user, so its failure cannot reach the engine or the cache.
  const admin = createRedisClient(redisOptions);
  const storeUser = `waitpoint_${crypto.randomUUID().replaceAll("-", "")}`;
  const password = crypto.randomUUID();
  await admin.call("ACL", "SETUSER", storeUser, "on", `>${password}`, "~*", "+@all");
  const storeClient = createRedisClient({ ...redisOptions, username: storeUser, password });
  const store = new WaitpointStoreCoordinator({ client: storeClient });

  const engine = new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: {
      redis: redisOptions,
      masterQueueConsumersDisabled: true,
      processWorkerQueueDebounceMs: 50,
    },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0001,
    },
    tracer: trace.getTracer("test", "0.0.0"),
    // The production resolver: the organization's featureFlags row decides.
    waitpointStoreEnabled: createWaitpointStoreEnabledResolver(
      () => undefined,
      createOrganizationFlagsReader({ prisma: prisma, ttlMs: 0, maxEntries: 1 }),
      0
    ),
    waitpointStore: store,
    waitpointFanoutStore: store,
    waitpointRouting: {
      store: new StoreWaitpointCoordinator({ store }),
      mintPolicy: { resolveMintMode: () => "redis", isCapabilityReady: () => true },
    },
  });

  const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await prisma.organization.update({
    where: { id: env.organization.id },
    data: { featureFlags: { waitpointStoreEnabled: storeEnabled } },
  });
  await setupBackgroundWorker(engine, env, ["session-agent"]);

  const friendlyId = RunId.generate().friendlyId;
  const run = await engine.trigger(
    {
      number: 1,
      friendlyId,
      environment: env,
      taskIdentifier: "session-agent",
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t_${friendlyId}`,
      spanId: `s_${friendlyId}`,
      workerQueue: "main",
      queue: "task/session-agent",
      isTest: false,
      tags: [],
    },
    prisma
  );
  const dequeued = await vi.waitFor(
    async () => {
      const d = await engine.dequeueFromWorkerQueue({
        consumerId: "session-agent",
        workerQueue: "main",
        blockingPopTimeoutSeconds: 1,
      });
      expect(d.length, "run never reached the worker queue").toBe(1);
      return d;
    },
    { timeout: 10_000, interval: 100 }
  );
  await engine.startRunAttempt({ runId: run.id, snapshotId: dequeued[0]!.snapshot.id });

  // Bind the real webapp modules to this engine and to a real cache client on the same Redis.
  const cache = new Redis({ ...redisOptions, keyPrefix: "tr:" });
  (globalThis as any).__trigger_singletons ??= {};
  const singletons = (globalThis as any).__trigger_singletons;
  singletons.RunEngine = engine;
  singletons.sessionStreamWaitpointCache = cache;
  vi.resetModules();
  const { appendedRecord, appendServerSessionRecord, completeSessionStreamWaitpoints } =
    await import("~/services/realtime/sessionChannelAppend.server");
  const { generatePresignedUrl } = await import("~/v3/objectStore.server");
  const { addSessionStreamWaitpoint, drainSessionStreamWaitpoints } =
    await import("~/services/sessionStreamWaitpointCache.server");
  const { getRealtimeStreamInstance } = await import("~/services/realtime/v1StreamsGlobal.server");
  const { S2RealtimeStreams } = await import("~/services/realtime/s2realtimeStreams.server");
  const session = { id: `session_${friendlyId}`, streamBasinName: null };
  const streams = getRealtimeStreamInstance(env, "v2", { session });
  if (!(streams instanceof S2RealtimeStreams)) throw new Error("S2 is not configured");

  // What the session-streams .wait() route and the SDK's token wait do: an untimed run-bound
  // MANUAL waitpoint, registered on the channel, with the run blocked on it.
  const registerWaiter = async (registration: Registration) => {
    const { waitpoint } = await engine.createManualWaitpoint({
      runId: run.id,
      environmentId: env.id,
      projectId: env.project.id,
      organizationId: env.organization.id,
    });
    if (registration === "sidecar-only") {
      await cache.sadd(`ssw:${env.id}:${addressingKey}:${io}:record`, waitpoint.id);
    } else {
      await addSessionStreamWaitpoint(
        env.id,
        addressingKey,
        io,
        waitpoint.id,
        undefined,
        registration === "record" ? { outputFormat: "record" } : undefined
      );
    }
    return waitpoint;
  };
  const waitpoint = await registerWaiter(registration);
  const blockOperation = storeEnabled
    ? await engine.waitpointSystem.buildStoreBlockOperation({
        runId: run.id,
        waitpointId: waitpoint.id,
        organizationId: env.organization.id,
      })
    : undefined;
  await engine.blockRunWithWaitpoint({
    runId: run.id,
    waitpoints: [waitpoint.id],
    projectId: env.project.id,
    organizationId: env.organization.id,
    ...(blockOperation ? { blockOperation, expectedEnvironmentId: env.id } : {}),
  });

  const executionStatus = async () =>
    (await engine.getRunExecutionData({ runId: run.id }))?.snapshot.executionStatus;
  const readWaitpoint = async (waitpointId = waitpoint.id) =>
    storeEnabled
      ? await engine.getStoreDateTimeWaitpoint({
          waitpointId,
          environmentId: env.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
        })
      : await prisma.waitpoint.findFirst({ where: { id: waitpointId } });
  const waitpointStatus = async () => (await readWaitpoint())?.status;
  /** What the woken run reads: the completion's output and its type. */
  const outputOf = async (waitpointId?: string) => {
    const row = await readWaitpoint(waitpointId);
    return { status: row?.status, value: row?.output, type: row?.outputType };
  };

  return {
    waitpointId: waitpoint.id,
    executionStatus,
    waitpointStatus,
    output: () => outputOf(),
    /** Registers another waiter on the same channel and returns its output reader. */
    addWaiter: async (registration: Registration) => {
      const { id } = await registerWaiter(registration);
      return { waitpointId: id, output: () => outputOf(id) };
    },
    /**
     * The object an offloaded output points at, read the way a run reads it: through a presigned
     * GET, with the object's content type as the packet type (`resolvePresignedPacketUrl`).
     */
    download: async (storedPath: string) => {
      const presigned = await generatePresignedUrl(
        env.project.externalRef,
        env.slug,
        storedPath,
        "GET"
      );
      if (!presigned.success) throw new Error(`presign failed: ${JSON.stringify(presigned)}`);
      const response = await fetch(presigned.url);
      expect(response.status).toBe(200);
      return { data: await response.text(), dataType: response.headers.get("content-type") };
    },
    /** An append that landed at `seqNum` under part id `id`, or that wrote nothing (`undefined`). */
    append: (part: string, appended?: { seqNum: number; id: string }) =>
      completeSessionStreamWaitpoints(
        env as AuthenticatedEnvironment,
        addressingKey,
        io,
        part,
        appended && appendedRecord(appended.seqNum, appended.id)
      ),
    appendServerRecord: (part: string) =>
      appendServerSessionRecord({
        environment: env as AuthenticatedEnvironment,
        session,
        addressingKey,
        io,
        part,
      }),
    /** Appends a record no waiter hears about, so the next record's seq is not 0. */
    appendUnannounced: (part: string) =>
      streams.appendPartToSessionStream(part, crypto.randomUUID(), addressingKey, io),
    readRecordsAfter: (seqNum: number) =>
      streams.readSessionStreamRecords(addressingKey, io, seqNum),
    // A real server-side rejection of every native-store command (NOPERM), then recovery.
    rejectStoreCommands: () => admin.call("ACL", "SETUSER", storeUser, "-@all"),
    restoreStoreCommands: () => admin.call("ACL", "SETUSER", storeUser, "+@all"),
    // Removes the native record itself, so every completion fails with WaitpointNotFoundError.
    deleteNativeRecord: () => admin.del(`wp:v1:{${waitpoint.id}}`),
    registeredIds: async () => (await drainSessionStreamWaitpoints(env.id, addressingKey, io)).ids,
    async cleanup() {
      await engine.quit();
      await store.quit();
      storeClient.disconnect();
      cache.disconnect();
      await admin.call("ACL", "DELUSER", storeUser);
      admin.disconnect();
    },
  };
}

describe("completeSessionStreamWaitpoints after a failed completion", () => {
  // Catches: a native waiter dropped when its completion fails after the drain, so it never wakes.
  containerTest(
    "native MANUAL waiter is woken by the next append",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true);
      try {
        expect(parseWaitpointId(t.waitpointId).format).not.toBe("legacy");
        expect(await t.executionStatus()).toBe("EXECUTING_WITH_WAITPOINTS");

        await t.rejectStoreCommands();
        try {
          await t.append('{"n":1}');
        } finally {
          await t.restoreStoreCommands();
        }
        expect(await t.waitpointStatus(), "first completion should have failed").toBe("PENDING");

        await t.append('{"n":2}');

        await expect
          .poll(t.waitpointStatus, {
            timeout: 5_000,
            interval: 100,
            message: "second append did not complete the native waitpoint",
          })
          .toBe("COMPLETED");
        await expect
          .poll(t.executionStatus, { timeout: 10_000, interval: 100, message: "run never resumed" })
          .toBe("EXECUTING");
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: native-only re-registration leaking into the flag-off legacy branch.
  containerTest(
    "flag-off legacy waiter is not re-registered (unchanged behaviour)",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, false);
      try {
        expect(parseWaitpointId(t.waitpointId).format).toBe("legacy");
        expect(await t.executionStatus()).toBe("EXECUTING_WITH_WAITPOINTS");

        // A real Postgres rejection of the completion write, then recovery.
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "Waitpoint" ADD CONSTRAINT reject_completion CHECK (status <> 'COMPLETED') NOT VALID`
        );
        try {
          await t.append('{"n":1}');
        } finally {
          await prisma.$executeRawUnsafe(
            `ALTER TABLE "Waitpoint" DROP CONSTRAINT reject_completion`
          );
        }
        expect(await t.waitpointStatus(), "first completion should have failed").toBe("PENDING");

        await t.append('{"n":2}');

        expect(await t.waitpointStatus()).toBe("PENDING");
        expect(await t.executionStatus()).toBe("EXECUTING_WITH_WAITPOINTS");
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: a native waiter with no record re-registered, with a fresh TTL, on every append.
  containerTest(
    "native waiter with a missing record is not re-registered",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true);
      try {
        expect(parseWaitpointId(t.waitpointId).format).not.toBe("legacy");
        expect(await t.deleteNativeRecord(), "native record key not found").toBe(1);

        await t.append('{"n":1}');

        expect(await t.registeredIds()).toEqual([]);
        expect(await t.executionStatus()).toBe("EXECUTING_WITH_WAITPOINTS");
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: a re-armed native waiter losing its record opt-in, so the append that finally wakes
  // it hands over the raw body and the run reads the record again.
  containerTest(
    "a re-armed native waiter keeps its record opt-in",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true, "record");
      try {
        await t.rejectStoreCommands();
        try {
          await t.append('{"n":1}', { seqNum: 1, id: "part-1" });
        } finally {
          await t.restoreStoreCommands();
        }
        expect(await t.waitpointStatus(), "first completion should have failed").toBe("PENDING");

        await t.append('{"n":2}', { seqNum: 2, id: "part-2" });

        await expectHandover(t, { seqNum: 2, id: "part-2", body: '{"n":2}' });
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: a native waiter re-armed after its oversized output failed to upload losing its
  // record opt-in, so the append that finally wakes it hands over the raw body.
  containerTest(
    "a native waiter re-armed after a failed upload keeps its record opt-in",
    async ({ prisma, redisOptions }) => {
      // Nothing listens on port 1, so the upload is refused. setup loads the webapp's env afresh,
      // so the endpoint is only this waiter's; the next test loads the real one again.
      const objectStoreBaseUrl = process.env.OBJECT_STORE_BASE_URL;
      process.env.OBJECT_STORE_BASE_URL = "http://127.0.0.1:1";
      const t = await setup(prisma, redisOptions, true, "record").finally(() => {
        process.env.OBJECT_STORE_BASE_URL = objectStoreBaseUrl;
      });
      try {
        const large = JSON.stringify({ kind: "message", text: "x".repeat(600 * 1024) });
        expect(Buffer.byteLength(large)).toBeGreaterThan(MAX_INLINE_COMPLETION_OUTPUT_BYTES);

        await t.append(large, { seqNum: 7, id: "part-7" });
        expect(await t.waitpointStatus(), "the failed upload should leave it pending").toBe(
          "PENDING"
        );

        await t.append('{"n":8}', { seqNum: 8, id: "part-8" });

        await expectHandover(t, { seqNum: 8, id: "part-8", body: '{"n":8}' });
      } finally {
        await t.cleanup();
      }
    }
  );
});

// A JSON body with quotes, escapes and a newline, so any re-encoding or split shows.
const body = JSON.stringify({ kind: "message", text: 'say "hi"\nthen \\ wait' });

type Waiter = Awaited<ReturnType<typeof setup>>;

/** Completed with the record format, read the way an opted-in SDK reads it. */
async function expectHandover(t: Waiter, expected: { seqNum: number; id: string; body: string }) {
  const output = await t.output();
  expect(output.status).toBe("COMPLETED");
  expect(output.type).toBe(SESSION_RECORD_OUTPUT_TYPE);
  expect(decodeSessionRecordOutput(output.value, output.type ?? undefined)).toEqual(expected);
}

/** A JSON message whose record output (header line plus body) is exactly `recordBytes` long. */
function bodyWithRecordSize(record: SessionRecordRef, recordBytes: number): string {
  const message = (text: string) => JSON.stringify({ kind: "message", text });
  const overhead = Buffer.byteLength(encodeSessionRecordOutput(record, message("")));
  const body = message("x".repeat(recordBytes - overhead));
  expect(Buffer.byteLength(encodeSessionRecordOutput(record, body))).toBe(recordBytes);
  return body;
}

/** Completed exactly as before the opt-in existed. */
async function expectRaw(t: Waiter, expectedBody: string) {
  expect(await t.output()).toEqual({
    status: "COMPLETED",
    value: expectedBody,
    type: "application/json",
  });
}

describe("session waiter output format", () => {
  // Catches: an opted-in waiter completed with the raw body (no hand-over), or with a seq, id or
  // body other than the record's; a waiter that did not opt in, or an append whose seq or part id
  // is unknown, completed with anything but today's raw output, which SDKs that read the output as
  // the message rely on.
  // Class test: an append completes an opted-in waiter with the record only when both the seq and
  // a non-empty part id are known; the rows with `id: ""` or no record pin that rule.
  containerTest.for([
    { storeEnabled: true, registration: "record", id: "part:7", expected: "record" },
    { storeEnabled: false, registration: "record", id: "part:7", expected: "record" },
    { storeEnabled: true, registration: "raw", id: "part:7", expected: "raw" },
    { storeEnabled: false, registration: "raw", id: "part:7", expected: "raw" },
    { storeEnabled: true, registration: "record", id: undefined, expected: "raw" },
    { storeEnabled: false, registration: "record", id: undefined, expected: "raw" },
    { storeEnabled: true, registration: "record", id: "", expected: "raw" },
    { storeEnabled: false, registration: "record", id: "", expected: "raw" },
  ] as const)(
    "store $storeEnabled, $registration waiter, appended with part id $id: completed $expected",
    async ({ storeEnabled, registration, id, expected }, { prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, storeEnabled, registration);
      try {
        // `id: undefined` is an append that wrote nothing (a lost claim): no seq, no id.
        const record = { seqNum: 7, id: id ?? "" };
        await t.append(body, id === undefined ? undefined : record);

        if (expected === "record") await expectHandover(t, { ...record, body });
        else await expectRaw(t, body);
        await expect
          .poll(t.executionStatus, { timeout: 10_000, interval: 100, message: "run never resumed" })
          .toBe("EXECUTING");
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: an opted-in waiter's oversized output offloaded in the record format, which the SDK
  // never decodes (it reads an offloaded output as a store ref and re-reads the channel) and which
  // leaves a stored object starting with the record header wherever the packet is handed out; or
  // the two waiters uploading the body twice instead of sharing one object.
  containerTest(
    "an oversized append completes raw and opted-in waiters with one shared raw object",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true, "raw");
      try {
        const optedIn = await t.addWaiter("record");
        const large = JSON.stringify({ kind: "message", text: "x".repeat(600 * 1024) });
        expect(Buffer.byteLength(large)).toBeGreaterThan(MAX_INLINE_COMPLETION_OUTPUT_BYTES);

        await t.append(large, { seqNum: 7, id: "part-7" });

        const rawOutput = await t.output();
        expect(rawOutput).toMatchObject({ status: "COMPLETED", type: "application/store" });
        expect(await optedIn.output()).toEqual(rawOutput);
        expect(await t.download(rawOutput.value!)).toEqual({
          data: large,
          dataType: "application/json",
        });
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: the record kept for an output whose header alone pushes it over the inline limit
  // (offloaded in the record format), or a record that fits dropped to raw, losing the hand-over.
  // The packet helper offloads at the limit itself, so `limit` is the first size that completes raw.
  containerTest.for([
    { recordBytes: MAX_INLINE_COMPLETION_OUTPUT_BYTES, expected: "raw" },
    { recordBytes: MAX_INLINE_COMPLETION_OUTPUT_BYTES - 1, expected: "record" },
  ] as const)(
    "an opted-in output of $recordBytes bytes with its header completes $expected",
    async ({ recordBytes, expected }, { prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true, "record");
      try {
        const record = { seqNum: 7, id: "part-7" };
        const message = bodyWithRecordSize(record, recordBytes);
        expect(Buffer.byteLength(message)).toBeLessThan(MAX_INLINE_COMPLETION_OUTPUT_BYTES);

        await t.append(message, record);

        if (expected === "record") await expectHandover(t, { ...record, body: message });
        else await expectRaw(t, message);
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: an opt-in left behind by a waiter an older pod already drained waking a waitpoint
  // that is no longer registered here.
  containerTest(
    "a sidecar entry with no registered waiter completes nothing",
    async ({ prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true, "sidecar-only");
      try {
        await t.append(body, { seqNum: 7, id: "part-7" });

        expect(await t.waitpointStatus()).toBe("PENDING");
        expect(await t.executionStatus()).toBe("EXECUTING_WITH_WAITPOINTS");
      } finally {
        await t.cleanup();
      }
    }
  );

  // Catches: a server-originated record (a close) waking an opted-in waiter without its seq and
  // id, or with a seq or id other than the ones S2 stored and a tail read would deliver.
  containerTest.for([
    { registration: "record", expected: "record" },
    { registration: "raw", expected: "raw" },
  ] as const)(
    "a server record completes a $registration waiter $expected",
    async ({ registration, expected }, { prisma, redisOptions }) => {
      const t = await setup(prisma, redisOptions, true, registration);
      try {
        const before = await t.appendUnannounced('{"earlier":true}');

        expect(await t.appendServerRecord(body)).toBe(true);

        const [record] = await t.readRecordsAfter(before);
        expect(record).toMatchObject({ seqNum: before + 1, data: body });
        expect(record!.id).not.toBe("");
        if (expected === "record") {
          await expectHandover(t, { seqNum: record!.seqNum, id: record!.id, body });
        } else {
          await expectRaw(t, body);
        }
      } finally {
        await t.cleanup();
      }
    }
  );
});
