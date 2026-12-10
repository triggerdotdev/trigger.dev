import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pendingChangeIndexKeyForRun, pendingChangeKey } from "../clickhouseFeed.js";
import { outflowMarkKey } from "../outflowMark.js";
import { snapshotKeys } from "../snapshotKeys.js";
import { buildActiveRunCreateInput, generation3RunId } from "../testFixtures/activeRunFixtures.js";
import {
  monitorCommands,
  type CommandMonitor,
  type MonitoredCommand,
} from "../testFixtures/redisMonitor.js";
import { ActiveRunStore } from "./activeRunStore.js";
import {
  activeRunChangeSequenceKey,
  activeRunConnectionsKey,
  activeRunEdgesKey,
  activeRunLifetimeKeys,
} from "./keys.js";

// The cycle count of the run that held a MemoryDB shard for 6 s in production.
const CYCLES = 36_124;
const OVERLAP_TTL_MS = 600_000;
const LIFETIME_COMMANDS = new Set(["persist", "pexpire", "pexpireat", "expire", "expireat"]);

async function startCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// Gives the run CYCLES completed-waitpoint cycle keys, as that many waits would have.
async function seedCycles(client: Cluster, runId: string): Promise<void> {
  const base = snapshotKeys(runId).e.slice(0, -2);
  for (let from = 1; from <= CYCLES; from += 2_000) {
    const pipeline = client.pipeline();
    for (let i = from; i < Math.min(from + 2_000, CYCLES + 1); i++) {
      pipeline.hset(`${base}:wp:${i}`, "order", "[]", "count", "0", "distinct", "[]");
    }
    await pipeline.exec();
  }
  await client.hset(snapshotKeys(runId).seq, "c", String(CYCLES));
}

// The largest number of lifetime commands any one script sent: a script's commands run without
// interruption on its node, so they are a contiguous stretch of that node's script commands.
function maxLifetimeCommandsPerScript(commands: MonitoredCommand[]): number {
  const current = new Map<number, number>();
  let max = 0;
  for (const command of commands) {
    if (!command.script) {
      current.set(command.port, 0);
      continue;
    }
    if (!LIFETIME_COMMANDS.has(command.name)) continue;
    const n = (current.get(command.port) ?? 0) + 1;
    current.set(command.port, n);
    max = Math.max(max, n);
  }
  return max;
}

// The run's lifetime keys that exist: these runs have no edges and no connections.
function heldLifetimeKeys(runId: string): string[] {
  return activeRunLifetimeKeys(runId, CYCLES).filter(
    (key) => key !== activeRunEdgesKey(runId) && key !== activeRunConnectionsKey(runId)
  );
}

async function lifetimes(client: Cluster, runId: string): Promise<number[]> {
  const keys = heldLifetimeKeys(runId);
  const out: number[] = [];
  for (let from = 0; from < keys.length; from += 2_000) {
    const pipeline = client.pipeline();
    for (const key of keys.slice(from, from + 2_000)) pipeline.pttl(key);
    out.push(...((await pipeline.exec()) ?? []).map(([, v]) => Number(v)));
  }
  return out;
}

describe.skipIf(!hasLocalRedisServer())("a run with tens of thousands of waitpoint cycles", () => {
  let cluster: LocalRedisCluster;
  let client: Cluster;
  let monitor: CommandMonitor;
  let store: ActiveRunStore;

  beforeAll(async () => {
    ({ cluster, client } = await startCluster());
    monitor = await monitorCommands(cluster.nodes);
    store = new ActiveRunStore({ client, overlapTtlMs: OVERLAP_TTL_MS });
  });

  afterAll(async () => {
    await monitor?.stop();
    await client?.quit();
    await cluster?.stop();
  });

  async function measured(call: () => Promise<unknown>): Promise<number> {
    const from = await monitor.mark();
    await call();
    const to = await monitor.mark();
    return maxLifetimeCommandsPerScript(monitor.commands().slice(from, to));
  }

  async function finalRunWithCycles(): Promise<{
    runId: string;
    entryId: string;
    sequence: bigint;
  }> {
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    await seedCycles(client, runId);
    await store.failRunPermanently(
      runId,
      {
        status: "COMPLETED_WITH_ERRORS",
        completedAt: new Date("2026-12-09T21:58:00.000Z"),
        error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "crashed" },
        usageDurationMs: 1_000,
      },
      { select: { id: true, status: true } }
    );
    await client.del(pendingChangeKey(runId));
    await client.zrem(pendingChangeIndexKeyForRun(runId), runId);
    return {
      runId,
      entryId: (await client.get(outflowMarkKey(runId)))!,
      sequence: BigInt((await client.get(activeRunChangeSequenceKey(runId)))!),
    };
  }

  it("a write to a live run sends no lifetime command per cycle key", async () => {
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    await seedCycles(client, runId);

    const max = await measured(() =>
      store.failRunPermanently(
        runId,
        {
          status: "COMPLETED_WITH_ERRORS",
          completedAt: new Date("2026-12-09T21:58:00.000Z"),
          error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "crashed" },
          usageDurationMs: 1_000,
        },
        { select: { id: true, status: true } }
      )
    );

    expect(max, "lifetime commands in the largest script").toBeLessThanOrEqual(16);
    expect(new Set(await lifetimes(client, runId))).toEqual(new Set([-1]));
  }, 120_000);

  it("the overlap gives every cycle key the run's lifetime in the script that hands it over", async () => {
    const { runId, entryId, sequence } = await finalRunWithCycles();

    let answer: unknown;
    const max = await measured(async () => {
      answer = await store.startOverlap({ runId, changeSequence: sequence, entryId });
    });

    expect(answer).toEqual({ kind: "started" });
    // The outflow drops the run once this script clears its mark, so nothing may be left for later.
    expect(max, "lifetime commands in the overlap's script").toBeGreaterThanOrEqual(CYCLES);
    const ttls = await lifetimes(client, runId);
    const keys = heldLifetimeKeys(runId);
    expect(
      keys.filter((_, i) => ttls[i] < OVERLAP_TTL_MS - 60_000 || ttls[i] > OVERLAP_TTL_MS)
    ).toEqual([]);
  }, 120_000);

  it("a write after the overlap removes every cycle key's lifetime in its own script", async () => {
    const { runId, entryId, sequence } = await finalRunWithCycles();
    await store.startOverlap({ runId, changeSequence: sequence, entryId });

    const max = await measured(() =>
      store.failRunPermanently(
        runId,
        {
          status: "COMPLETED_WITH_ERRORS",
          completedAt: new Date("2026-12-09T22:00:00.000Z"),
          error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "again" },
          usageDurationMs: 1_000,
        },
        { select: { id: true, status: true } }
      )
    );

    // A cycle key left on the overlap's deadline would expire under the live run.
    expect(max, "lifetime commands in the write's script").toBeGreaterThanOrEqual(CYCLES);
    expect(new Set(await lifetimes(client, runId))).toEqual(new Set([-1]));
  }, 120_000);
});
