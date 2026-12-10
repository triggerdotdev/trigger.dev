import { describe, expect } from "vitest";
import { isolatedRedisTest } from "@internal/testcontainers";
import { createRedisClient, type Redis } from "@internal/redis";
import {
  RedisSnapshotStore,
  type PreparedPgUnit,
  type SnapshotEntryInput,
} from "./redisSnapshotStore.js";
import { snapshotKeys } from "./snapshotKeys.js";
import { monitorCommands } from "./testFixtures/redisMonitor.js";

// Over the 500-key batch, so every terminal write needs follow-up batches.
const CYCLES = 1_000;
const BATCH = 500;
// Expiry writes a script may make beyond one batch of cycle keys: e, idx, cur, seq and res.
const FIXED_EXPIRES = 5;
const TTL_MS = 600_000;

function entry(id: string, runId: string): SnapshotEntryInput {
  return {
    id,
    runId,
    engine: "V2",
    executionStatus: "EXECUTING",
    description: "d",
    runStatus: "EXECUTING",
    createdAt: "2026-12-09T00:00:00.000Z",
    environmentId: "env_1",
    environmentType: "PRODUCTION",
    projectId: "proj_1",
    organizationId: "org_1",
  };
}

async function runWithCycles(store: RedisSnapshotStore, runId: string): Promise<string> {
  await store.append({
    entry: entry("s0", runId),
    kind: "birth",
    isTerminal: false,
    residency: "redis-primary",
  });
  let head = "s0";
  for (let i = 1; i <= CYCLES; i++) {
    const id = `s${i}`;
    const res = await store.append({
      entry: entry(id, runId),
      kind: "transition",
      isTerminal: false,
      expectedCur: head,
      cycle: { kind: "new", completedWaitpoints: [{ id: `w_${i}`, index: 0 }] },
    });
    expect(res.outcome).toBe("written");
    head = id;
  }
  return head;
}

// The total expiry writes of `op`, and the most any one script made: a script's commands run back to
// back on the node, between the client commands that start them.
async function expiresPerScript(
  redisOptions: { host?: string; port?: number },
  op: () => Promise<unknown>
) {
  const monitor = await monitorCommands([
    { host: redisOptions.host ?? "localhost", port: redisOptions.port ?? 6379 },
  ]);
  try {
    const from = await monitor.mark();
    await op();
    const to = await monitor.mark();
    let expires = 0;
    let current = 0;
    let maxPerScript = 0;
    for (const c of monitor.commands().slice(from, to)) {
      if (!c.script) {
        current = 0;
        continue;
      }
      if (c.name !== "pexpire" && c.name !== "pexpireat") continue;
      expires++;
      current++;
      maxPerScript = Math.max(maxPerScript, current);
    }
    return { expires, maxPerScript };
  } finally {
    await monitor.stop();
  }
}

// Leaves the follow-up batches of `op` undone, as when the finalize reply is lost before the client
// starts them.
async function withoutFollowUpBatches<T>(store: RedisSnapshotStore, op: () => Promise<T>) {
  const redis = (store as unknown as { redis: Record<string, unknown> }).redis;
  const real = redis.expireSnapshotCycleBatch;
  redis.expireSnapshotCycleBatch = () => Promise.reject(new Error("Command timed out"));
  try {
    return await op();
  } finally {
    redis.expireSnapshotCycleBatch = real;
  }
}

async function expectCycleKeysExpireWithState(raw: Redis, runId: string, cycles: number) {
  const k = snapshotKeys(runId);
  const statePttl = await raw.pttl(k.seq);
  expect(statePttl, "seq has the terminal lifetime").toBeGreaterThan(TTL_MS - 60_000);
  const base = k.e.slice(0, -2);
  const pipeline = raw.pipeline();
  for (let i = 1; i <= cycles; i++) pipeline.pttl(`${base}:wp:${i}`);
  const ttls = ((await pipeline.exec()) ?? []).map(([, v]) => Number(v));
  const off = ttls
    .map((t, i) => [i + 1, t] as const)
    .filter(([, t]) => Math.abs(t - statePttl) > 5_000);
  expect(off, "every cycle key expires with the run state").toEqual([]);
}

// The batch script the store runs after a write; called directly to replay a batch that was still
// pending when another write landed.
function nextBatch(store: RedisSnapshotStore, runId: string): Promise<number> {
  const k = snapshotKeys(runId);
  const redis = (
    store as unknown as { redis: { expireSnapshotCycleBatch: (...a: string[]) => Promise<number> } }
  ).redis;
  return redis.expireSnapshotCycleBatch(k.e, k.idx, k.cur, k.seq, String(BATCH));
}

async function terminalRunWithPendingBatches(
  store: RedisSnapshotStore,
  raw: Redis,
  runId: string
): Promise<void> {
  const head = await runWithCycles(store, runId);
  await store.append({
    entry: entry("s_done", runId),
    kind: "transition",
    isTerminal: true,
    expectedCur: head,
  });
  // As if the follow-up batches had not run yet.
  await raw.hset(snapshotKeys(runId).seq, "xn", "1");
}

async function cycleTtls(raw: Redis, runId: string): Promise<number[]> {
  const base = snapshotKeys(runId).e.slice(0, -2);
  const pipeline = raw.pipeline();
  for (let i = 1; i <= CYCLES; i++) pipeline.pttl(`${base}:wp:${i}`);
  return ((await pipeline.exec()) ?? []).map(([, v]) => Number(v));
}

describe("terminal cycle-key expiry is bounded per script call", () => {
  isolatedRedisTest(
    "a terminal append on a run with many cycles expires every cycle key without one long script",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_append";
        const head = await runWithCycles(store, runId);

        const m = await expiresPerScript(redisOptions, () =>
          store.append({
            entry: entry("s_done", runId),
            kind: "transition",
            isTerminal: true,
            expectedCur: head,
          })
        );

        expect(m.expires, "all cycle keys were expired").toBeGreaterThanOrEqual(CYCLES);
        expect(m.maxPerScript, "expiry writes in the largest script").toBeLessThanOrEqual(
          BATCH + FIXED_EXPIRES
        );
        await expectCycleKeysExpireWithState(raw, runId, CYCLES);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );

  isolatedRedisTest(
    "a finalize of several entries after the run is terminal re-expires each cycle key once, in bounded scripts",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_finalize";
        const head = await runWithCycles(store, runId);
        await store.append({
          entry: entry("s_done", runId),
          kind: "transition",
          isTerminal: true,
          expectedCur: head,
        });

        const staged = ["s_after_1", "s_after_2", "s_after_3"];
        const unit: PreparedPgUnit = {
          protocolVersion: 1,
          transitionToken: "tok_after",
          postgresXid: "1",
          runId,
          organizationId: "org_1",
          residency: "redis-primary",
          logicalRunStoreRoute: "logical:1",
          entries: staged.map((id, i) => ({
            entry: entry(id, runId),
            kind: "transition" as const,
            isTerminal: false,
            expectedCur: i === 0 ? "s_done" : staged[i - 1],
          })),
        };
        expect((await store.prepare(unit)).outcome).toBe("prepared");

        const m = await expiresPerScript(redisOptions, () => store.finalize(runId, "tok_after"));

        expect(m.expires, "each cycle key re-expired once, not once per staged entry").toBeLessThan(
          CYCLES + staged.length * FIXED_EXPIRES + BATCH
        );
        expect(m.maxPerScript, "expiry writes in the largest script").toBeLessThanOrEqual(
          BATCH + staged.length * FIXED_EXPIRES
        );
        await expectCycleKeysExpireWithState(raw, runId, CYCLES);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );

  isolatedRedisTest(
    "a cycle minted after the run is terminal takes the run's lifetime",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_late_cycle";
        const head = await runWithCycles(store, runId);
        await store.append({
          entry: entry("s_done", runId),
          kind: "transition",
          isTerminal: true,
          expectedCur: head,
        });
        await store.append({
          entry: entry("s_late", runId),
          kind: "transition",
          isTerminal: false,
          expectedCur: "s_done",
          cycle: { kind: "new", completedWaitpoints: [{ id: "w_late", index: 0 }] },
        });
        await expectCycleKeysExpireWithState(raw, runId, CYCLES + 1);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );

  isolatedRedisTest(
    "a pending batch gives no lifetime back after a write removed the run's lifetimes",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_persisted";
        const k = snapshotKeys(runId);
        await terminalRunWithPendingBatches(store, raw, runId);
        // What the active-run write frame's removeRunLifetimes does.
        const base = k.e.slice(0, -2);
        await Promise.all([k.e, k.idx, k.cur, k.seq].map((key) => raw.persist(key)));
        for (let i = 1; i <= CYCLES; i++) await raw.persist(`${base}:wp:${i}`);

        expect(await nextBatch(store, runId)).toBe(0);

        expect(
          (await cycleTtls(raw, runId)).filter((t) => t !== -1),
          "cycle keys stay persistent"
        ).toEqual([]);
        expect(await raw.hmget(k.seq, "xd", "xn"), "the cursor is dropped").toEqual([null, null]);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );

  isolatedRedisTest(
    "a pending batch does not overwrite a later deadline that another write gave every key",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_old_writer";
        const k = snapshotKeys(runId);
        await terminalRunWithPendingBatches(store, raw, runId);
        // What a writer that expires every key in one script does, with a later deadline.
        const later = 2 * TTL_MS;
        const base = k.e.slice(0, -2);
        await Promise.all([k.e, k.idx, k.cur, k.seq].map((key) => raw.pexpire(key, later)));
        for (let i = 1; i <= CYCLES; i++) await raw.pexpire(`${base}:wp:${i}`, later);

        expect(await nextBatch(store, runId)).toBe(0);

        const early = (await cycleTtls(raw, runId)).filter((t) => t < later - 60_000);
        expect(early, "no cycle key is pulled back to the older deadline").toEqual([]);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );
  isolatedRedisTest(
    "a finalize repeated after a lost reply expires every cycle key",
    async ({ redisOptions }) => {
      const store = new RedisSnapshotStore({
        redisOptions,
        completedTtlMs: TTL_MS,
        cycleExpiryBatchSize: BATCH,
      });
      const raw = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const runId = "run_cycle_expiry_lost_reply";
        const head = await runWithCycles(store, runId);
        const unit: PreparedPgUnit = {
          protocolVersion: 1,
          transitionToken: "tok_done",
          postgresXid: "1",
          runId,
          organizationId: "org_1",
          residency: "redis-primary",
          logicalRunStoreRoute: "logical:1",
          entries: [
            {
              entry: entry("s_done", runId),
              kind: "transition",
              isTerminal: true,
              expectedCur: head,
            },
          ],
        };
        expect((await store.prepare(unit)).outcome).toBe("prepared");
        await withoutFollowUpBatches(store, () => store.finalize(runId, "tok_done"));
        expect(
          (await cycleTtls(raw, runId)).filter((t) => t === -1).length,
          "the first finalize left cycle keys without a lifetime"
        ).toBe(CYCLES - BATCH);

        expect((await store.finalize(runId, "tok_done")).outcome).toBe("noop");

        await expectCycleKeysExpireWithState(raw, runId, CYCLES);
      } finally {
        await store.quit();
        await raw.quit();
      }
    }
  );
});
