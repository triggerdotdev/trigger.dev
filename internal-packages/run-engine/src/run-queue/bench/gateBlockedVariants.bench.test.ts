/**
 * Dequeue benchmark for a keyed gate at its cap blocking many concurrency-key variants.
 *
 * One task queue. Every run is keyed by a session (its concurrencyKey) and also holds a
 * gate keyed by its tenant (`gates: [{ queue: "limit/tenant", concurrencyKey: tenant }]`).
 * Tenant A always sits at the gate's per-key cap (so the zero row is a like-for-like
 * baseline) with BLOCKED queued sessions that cannot start.
 * Ten other tenants have room: 50 light sessions of 4 runs each. A further tenant has one
 * heavy session of 60 older runs. Served runs are acknowledged straight away, so those
 * tenants always have capacity and any slowdown is the scan's doing.
 *
 * Worst-case ordering on purpose: the blocked sessions are the oldest and the first to
 * register, so they lead the dequeue's age-ordered scan.
 * The heavy session registers last but holds the oldest runs outside tenant A.
 *
 * Reports, per blocked-session count:
 * calls and seconds to drain the light sessions and everything, calls that served nothing
 * and the longest such streak, the heavy session's share of the first 20 calls' serves
 * (age order gives it one per call), client wall
 * time, and Redis-side script time and command count from `INFO commandstats`.
 *
 * A second benchmark keeps the light sessions enqueuing fresh runs at a steady rate for the
 * whole measurement, so work that arrives after a blocked variant's one-second back-off has
 * expired sorts behind it. It reports the wait from enqueue to serve, split into the first
 * five seconds and the rest so a one-off sweep can be told from a recurring stall, the
 * runs served per dequeue script call, and the seconds in which no run was
 * served. It runs twice: polled at a fixed interval, and "live", where the queue's own
 * master-queue consumers and debounced dequeue job drive the script at production
 * settings (LIVE below) and a consumer pops the worker queue. BENCH_ARRIVAL_PACING=live
 * runs only that half.
 *
 * Run on demand with `pnpm run test:bench` (kept out of the default suite). Results print
 * as tables and land as JSON in `.bench/run-queue-gate-blocked-variants.json` and
 * `.bench/run-queue-gate-blocked-arrivals.json`.
 *
 * Knobs, all optional: BENCH_BLOCKED (comma list, default "0,10,60,200,1000"),
 * BENCH_CALL_INTERVAL_MS (comma list of pauses between calls, default "50,250": a blocked
 * variant is backed off for one second, so the pause decides how often it returns to the
 * scan), BENCH_MAX_SECONDS (per scenario, default 60), BENCH_ARRIVAL_BLOCKED (comma list,
 * default "0,60,200,1000"), BENCH_ARRIVAL_RATE (runs per second, default 20),
 * BENCH_ARRIVAL_SECONDS (default 20), BENCH_ARRIVAL_POLL_MS (fixed-interval run, default
 * 250), BENCH_WAKE_BLOCKED (comma list, default "60,200,1000"), BENCH_WAKE_SECONDS (default
 * 60), BENCH_WAKE_RUN_MS (duration of a capped-tenant run, default 500), BENCH_OUT_DIR,
 * BENCH_POOLS (gate pools with one parked sub-queue each in the many-pools run, default 500),
 * BENCH_STEADY_PARKED (sub-queues parked in the steady-state run, default 10000),
 * BENCH_POOLS_HOLDERS (same|other: which queue the pool holders run on, default other),
 * BENCH_POOLS_RELEASES (holders released in the many-pools run, default all),
 * BENCH_GATE_SKIP_AHEAD=1 (read past gate-blocked sub-queues; off by default).
 */
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

vi.setConfig({ testTimeout: 900_000 });

const BLOCKED = (process.env.BENCH_BLOCKED ?? "0,10,60,200,1000").split(",").map(Number);
const INTERVALS = (process.env.BENCH_CALL_INTERVAL_MS ?? "50,250").split(",").map(Number);
const MAX_SECONDS = Number(process.env.BENCH_MAX_SECONDS ?? 60);
const ARRIVAL_BLOCKED = (process.env.BENCH_ARRIVAL_BLOCKED ?? "0,60,200,1000")
  .split(",")
  .map(Number);
const ARRIVAL_RATE = Number(process.env.BENCH_ARRIVAL_RATE ?? 20);
const ARRIVAL_SECONDS = Number(process.env.BENCH_ARRIVAL_SECONDS ?? 20);
const ARRIVAL_POLL_MS = Number(process.env.BENCH_ARRIVAL_POLL_MS ?? 250);
const WAKE_BLOCKED = (process.env.BENCH_WAKE_BLOCKED ?? "60,200,1000").split(",").map(Number);
const WAKE_SECONDS = Number(process.env.BENCH_WAKE_SECONDS ?? 60);
const WAKE_RUN_MS = Number(process.env.BENCH_WAKE_RUN_MS ?? 500);
const SKIP_AHEAD = process.env.BENCH_GATE_SKIP_AHEAD === "1";
const POOLS_HOLDERS_SAME = process.env.BENCH_POOLS_HOLDERS === "same";
const POOLS = Number(process.env.BENCH_POOLS ?? 500);
const STEADY_PARKED = Number(process.env.BENCH_STEADY_PARKED ?? 10_000);
const OUT_DIR = process.env.BENCH_OUT_DIR ?? join(process.cwd(), "..", "..", ".bench");
// Hold-off before capacity frees in the wake, cross-queue and many-pools runs, so the
// blocked sub-queues' retry delay has ramped up. 0 keeps each scenario's own pause.
const AGE_MS = Number(process.env.BENCH_AGE_MS ?? 0);

const SHARD_COUNT = 12;
const MAX_COUNT = 10;
const QUEUE = "task/bench-task";
const OTHER_QUEUE = "task/bench-other-task";
const GATE = "limit/tenant";
const GATE_PER_KEY = 5;
const KEY_PREFIX = "runqueue:bench:";
const TENANTS = 10;
const LIGHT_SESSIONS_PER_TENANT = 5;
const LIGHT_RUNS_PER_SESSION = 4;
const HEAVY_RUNS = 60;
const HEAVY_SESSION = "tH-heavy";
const FAIRNESS_CALLS = 20;

/** Settings for the live run, taken from a production engine worker's configuration. */
const LIVE = {
  masterQueueConsumersIntervalMs: Number(process.env.BENCH_SWEEP_MS ?? 5_000),
  masterQueueCooloffPeriodMs: Number(process.env.BENCH_COOLOFF_MS ?? 10_000),
  masterQueueCooloffCountThreshold: Number(process.env.BENCH_COOLOFF_COUNT ?? 10),
  processWorkerQueueDebounceMs: 200,
  workerPollIntervalMs: 1_000,
  workerImmediatePollIntervalMs: 20,
  workerConcurrency: { workers: 4, tasksPerWorker: 20, limit: 50 },
  selection: {
    parentQueueLimit: 2_400,
    biases: {
      concurrencyLimitBias: 0.75,
      availableCapacityBias: 0.3,
      queueAgeRandomization: 0.25,
    },
  },
};

const keys = new RunQueueFullKeyProducer();

const env = {
  id: "e-bench",
  type: "PRODUCTION" as const,
  maximumConcurrencyLimit: 100_000,
  concurrencyLimitBurstFactor: new Decimal(1.0),
  project: { id: "p-bench" },
  organization: { id: "o-bench" },
};

/**
 * `live` runs the queue's own dequeue machinery (nothing emulated) at LIVE settings: a
 * master-queue consumer per shard, and the dequeue job that every enqueue and
 * acknowledgement schedules, debounced and picked up by the queue's own worker.
 */
function createQueue(redisContainer: any, live = false, meter?: any) {
  const redis = {
    keyPrefix: KEY_PREFIX,
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  };
  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 100_000,
    logger: new Logger("RunQueue", "error"),
    retryOptions: {
      maxAttempts: 5,
      factor: 1.1,
      minTimeoutInMs: 100,
      maxTimeoutInMs: 1_000,
      randomize: true,
    },
    keys,
    shardCount: SHARD_COUNT,
    masterQueueConsumersDisabled: !live,
    masterQueueConsumersIntervalMs: LIVE.masterQueueConsumersIntervalMs,
    masterQueueConsumerDequeueCount: MAX_COUNT,
    masterQueueCooloffPeriodMs: LIVE.masterQueueCooloffPeriodMs,
    masterQueueCooloffCountThreshold: LIVE.masterQueueCooloffCountThreshold,
    processWorkerQueueDebounceMs: LIVE.processWorkerQueueDebounceMs,
    concurrencyKeyLimitsEnabled: true,
    workerOptions: live
      ? {
          pollIntervalMs: LIVE.workerPollIntervalMs,
          immediatePollIntervalMs: LIVE.workerImmediatePollIntervalMs,
          concurrency: LIVE.workerConcurrency,
        }
      : { disabled: true },
    totalConcurrencyEnabled: true,
    gatesEnabled: true,
    gateSkipAhead: {
      enabled: SKIP_AHEAD,
      readMultiplier: process.env.BENCH_READ_MULTIPLIER
        ? Number(process.env.BENCH_READ_MULTIPLIER)
        : undefined,
      park: PARK_RATE
        ? {
            // BENCH_PARK_ACTIVE=0: parking installed but its runtime switch off.
            active: () => process.env.BENCH_PARK_ACTIVE !== "0",
            rechecksPerSecond: PARK_RATE,
            maxMs: () => PARK_MAX_MS,
          }
        : undefined,
    },
    meter,
    queueSelectionStrategy: new FairQueueSelectionStrategy({
      redis,
      keys,
      ...(live ? LIVE.selection : {}),
    }),
    redis,
  } as any) as any;
}

async function enqueue(
  queue: any,
  runId: string,
  session: string,
  tenant: string,
  at: number,
  skipDequeueProcessing = true,
  queueName = QUEUE
) {
  const message: InputPayload = {
    runId,
    taskIdentifier: queueName,
    orgId: env.organization.id,
    projectId: env.project.id,
    environmentId: env.id,
    environmentType: env.type,
    queue: queueName,
    concurrencyKey: session,
    timestamp: at,
    attempt: 0,
    gates: [{ queue: GATE, concurrencyKey: tenant }],
  };
  await queue.enqueueMessage({ env, message, workerQueue: "main", skipDequeueProcessing });
}

function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Script time and total commands Redis ran since the last RESETSTAT, excluding this probe. */
async function redisSide(queue: any) {
  const info: string = await queue.redis.info("commandstats");
  let scriptUsec = 0;
  let commands = 0;
  const calls: Record<string, number> = {};
  for (const line of info.split("\n")) {
    const match = /^cmdstat_([^:]+):calls=(\d+),usec=(\d+)/.exec(line);
    if (!match) continue;
    const [, name, count, usec] = match;
    if (name === "config|resetstat" || name === "config" || name === "info") continue;
    if (name === "evalsha" || name === "eval") {
      scriptUsec += Number(usec);
    }
    commands += Number(count);
    calls[name] = Number(count);
  }
  return { scriptUsec, commands, calls };
}

/** How long the hinted sub-queues have been blocked: a hint's sixth element is its block time. */
async function hintAges(queue: any) {
  const hintKeys = (await queue.redis.keys(`${KEY_PREFIX}*ckHint:*`)).map((k: string) =>
    k.slice(KEY_PREFIX.length)
  );
  const now = Date.now();
  const ages: number[] = [];
  for (let i = 0; i < hintKeys.length; i += 500) {
    for (const raw of await queue.redis.mget(...hintKeys.slice(i, i + 500))) {
      const hint = raw ? JSON.parse(raw) : null;
      if (Array.isArray(hint) && typeof hint[5] === "number") ages.push(now - hint[5]);
    }
  }
  return {
    hintsAtRelease: ages.length,
    hintAgeMinMs: ages.length ? Math.min(...ages) : 0,
    hintAgeP50Ms: percentile(ages, 0.5),
    hintAgeMaxMs: ages.length ? Math.max(...ages) : 0,
  };
}

/**
 * Waits AGE_MS while the shard is dequeued once a second, so every blocked sub-queue is read,
 * hinted and ages. Left alone, the master-queue consumer stops reading an all-blocked queue.
 */
async function ageBacklog(queue: any) {
  const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);
  const until = Date.now() + AGE_MS;
  while (Date.now() < until) {
    const admitted = await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
    if (admitted.length > 0) throw new Error(`ageing admitted ${admitted.length} runs`);
    await sleep(Math.min(1_000, Math.max(0, until - Date.now())));
  }
}

async function runScenario(redisContainer: any, blocked: number, interval: number) {
  const queue = createQueue(redisContainer);
  try {
    await queue.redis.flushdb();
    await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, GATE, GATE_PER_KEY);
    const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);
    const t0 = Date.now() - 600_000;

    for (let i = 0; i < GATE_PER_KEY; i++) {
      await enqueue(queue, `a-hold-${i}`, `tA-hold-${i}`, "tA", t0 - 1000 + i);
    }
    const holders = await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
    if (holders.length !== GATE_PER_KEY) {
      throw new Error(`expected ${GATE_PER_KEY} holders at the gate cap, got ${holders.length}`);
    }
    for (let i = 0; i < blocked; i++) {
      await enqueue(queue, `a-blocked-${i}`, `tA-s${i}`, "tA", t0 + i);
    }

    let pending = 0;
    let lightPending = 0;
    for (let t = 1; t <= TENANTS; t++) {
      for (let s = 0; s < LIGHT_SESSIONS_PER_TENANT; s++) {
        for (let r = 0; r < LIGHT_RUNS_PER_SESSION; r++) {
          const at = t0 + 10_000 + t * 100 + s * 10 + r;
          await enqueue(queue, `t${t}-s${s}-r${r}`, `t${t}-s${s}`, `t${t}`, at);
          pending++;
          lightPending++;
        }
      }
    }
    for (let i = 0; i < HEAVY_RUNS; i++) {
      await enqueue(queue, `heavy-${i}`, HEAVY_SESSION, "tH", t0 + 5_000 + i);
      pending++;
    }

    const wallMs: number[] = [];
    const scriptUsec: number[] = [];
    const commands: number[] = [];
    let calls = 0;
    let zeroCalls = 0;
    let zeroStreak = 0;
    let longestZeroStreak = 0;
    let lightDrainedAt = 0;
    let lightDrainedSec = 0;
    const loopStartedAt = performance.now();
    const elapsedSec = () => round((performance.now() - loopStartedAt) / 1000);
    let heavyEarly = 0;
    let servedEarly = 0;

    while (pending > 0 && elapsedSec() < MAX_SECONDS) {
      await sleep(interval);
      await queue.redis.call("CONFIG", "RESETSTAT");
      const startedAt = performance.now();
      const served = await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
      wallMs.push(performance.now() - startedAt);
      const side = await redisSide(queue);
      scriptUsec.push(side.scriptUsec);
      commands.push(side.commands);
      calls++;

      if (served.length === 0) {
        zeroCalls++;
        zeroStreak++;
        longestZeroStreak = Math.max(longestZeroStreak, zeroStreak);
      } else {
        zeroStreak = 0;
      }

      for (const item of served) {
        if (item.messageId.startsWith("a-")) {
          throw new Error(`benchmark invariant broken: ${item.messageId} passed a full gate`);
        }
        const heavy = item.message.concurrencyKey === HEAVY_SESSION;
        if (calls <= FAIRNESS_CALLS) {
          servedEarly++;
          if (heavy) heavyEarly++;
        }
        if (!heavy) lightPending--;
        pending--;
        await queue.acknowledgeMessage(
          { orgId: env.organization.id, environmentId: env.id, messageId: item.messageId },
          {
            skipDequeueProcessing: true,
          }
        );
      }
      if (lightPending === 0 && lightDrainedAt === 0) {
        lightDrainedAt = calls;
        lightDrainedSec = elapsedSec();
      }
    }

    return {
      skipAhead: SKIP_AHEAD,
      intervalMs: interval,
      blocked,
      lightDrainedAt: lightDrainedAt || `>${calls}`,
      lightDrainedSec: lightDrainedSec || `>${elapsedSec()}`,
      allDrainedAt: pending === 0 ? calls : `>${calls}`,
      allDrainedSec: pending === 0 ? elapsedSec() : `>${elapsedSec()}`,
      zeroCalls,
      longestZeroStreak,
      heavySharePct: round((heavyEarly / (servedEarly || 1)) * 100),
      wallP50Ms: round(percentile(wallMs, 0.5)),
      wallP95Ms: round(percentile(wallMs, 0.95)),
      wallMaxMs: round(Math.max(...wallMs)),
      scriptP50Us: percentile(scriptUsec, 0.5),
      scriptMaxUs: Math.max(...scriptUsec),
      cmdsP50: percentile(commands, 0.5),
      cmdsMax: Math.max(...commands),
    };
  } finally {
    await queue.quit();
  }
}

/** Tenant A at its gate cap with `blocked` old queued sessions, seeded with nothing polling. */
async function seedBlockedTenant(redisContainer: any, blocked: number) {
  const queue = createQueue(redisContainer);
  try {
    await queue.redis.flushdb();
    await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, GATE, GATE_PER_KEY);
    const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);
    const t0 = Date.now() - 600_000;
    for (let i = 0; i < GATE_PER_KEY; i++) {
      await enqueue(queue, `a-hold-${i}`, `tA-hold-${i}`, "tA", t0 - 1000 + i);
    }
    const holders = await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
    if (holders.length !== GATE_PER_KEY) {
      throw new Error(`expected ${GATE_PER_KEY} holders at the gate cap, got ${holders.length}`);
    }
    for (let i = 0; i < blocked; i++) {
      await enqueue(queue, `a-blocked-${i}`, `tA-s${i}`, "tA", t0 + i);
    }
  } finally {
    await queue.quit();
  }
}

async function runArrivalScenario(redisContainer: any, blocked: number, live: boolean) {
  await seedBlockedTenant(redisContainer, blocked);
  const dequeues = dequeueCallCounter();
  const queue = createQueue(redisContainer, live, dequeues.meter);
  try {
    const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);

    const enqueuedAt = new Map<string, number>();
    const waits: Array<{ at: number; wait: number }> = [];
    const startedAt = Date.now();
    const endsAt = startedAt + ARRIVAL_SECONDS * 1000;

    const serve = async (messageId: string) => {
      if (messageId.startsWith("a-")) {
        throw new Error(`benchmark invariant broken: ${messageId} passed a full gate`);
      }
      const at = Date.now();
      waits.push({ at: at - startedAt, wait: at - enqueuedAt.get(messageId)! });
      enqueuedAt.delete(messageId);
      await queue.acknowledgeMessage(
        { orgId: env.organization.id, environmentId: env.id, messageId: messageId },
        {
          skipDequeueProcessing: !live,
        }
      );
    };

    const arrivals = (async () => {
      let sent = 0;
      while (Date.now() < endsAt) {
        const due = Math.floor(((Date.now() - startedAt) / 1000) * ARRIVAL_RATE);
        while (sent < due) {
          const tenant = (sent % TENANTS) + 1;
          const session = Math.floor(sent / TENANTS) % LIGHT_SESSIONS_PER_TENANT;
          const runId = `l-${sent}`;
          enqueuedAt.set(runId, Date.now());
          await enqueue(queue, runId, `t${tenant}-s${session}`, `t${tenant}`, Date.now(), !live);
          sent++;
        }
        await sleep(5);
      }
      return sent;
    })();

    const consumer = (async () => {
      let nextPollAt = startedAt;
      while (Date.now() < endsAt) {
        if (live) {
          const popped = await queue.dequeueMessageFromWorkerQueue("bench", "main", {
            blockingPop: true,
            blockingPopTimeoutSeconds: 1,
          });
          if (popped) await serve(popped.messageId);
        } else if (Date.now() >= nextPollAt) {
          nextPollAt += ARRIVAL_POLL_MS;
          for (const item of await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT)) {
            await serve(item.messageId);
          }
        } else {
          await sleep(5);
        }
      }
    })();

    const [sent] = await Promise.all([arrivals, consumer]);

    const servedSeconds = new Set(
      waits.filter((w) => w.at < ARRIVAL_SECONDS * 1000).map((w) => Math.floor(w.at / 1000))
    );
    const early = waits.filter((w) => w.at < 5_000).map((w) => w.wait);
    const late = waits.filter((w) => w.at >= 5_000).map((w) => w.wait);
    const all = waits.map((w) => w.wait);
    const scriptCalls = await dequeues.calls();
    return {
      skipAhead: SKIP_AHEAD,
      pacing: live ? "live" : `every ${ARRIVAL_POLL_MS}ms`,
      blocked,
      sent,
      served: waits.length,
      unservedAtEnd: sent - waits.length,
      waitP50Ms: percentile(all, 0.5),
      waitP95Ms: percentile(all, 0.95),
      waitMaxMs: all.length ? Math.max(...all) : 0,
      first5sP95Ms: percentile(early, 0.95),
      after5sP95Ms: percentile(late, 0.95),
      after5sMaxMs: late.length ? Math.max(...late) : 0,
      scriptCalls,
      scriptCallsPerSec: round(scriptCalls / ARRIVAL_SECONDS),
      servedPerCall: round(waits.length / (scriptCalls || 1)),
      secondsWithNoServe: ARRIVAL_SECONDS - servedSeconds.size,
    };
  } finally {
    await queue.quit();
  }
}

/**
 * Counts concurrency-key dequeue script calls from the run queue's own
 * `runqueue.dequeue.script.duration` histogram, read through a real meter: pass `meter` to
 * createQueue. `calls()` is the count since the queue was created or `reset()` last ran.
 */
function dequeueCallCounter() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
  const provider = new MeterProvider({ readers: [reader] });
  let baseline = 0;
  const total = async () => {
    exporter.reset();
    await reader.forceFlush();
    const histogram = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "runqueue.dequeue.script.duration");
    let calls = 0;
    for (const point of histogram?.dataPoints ?? []) {
      if (point.attributes.script === "ck") calls += (point.value as { count: number }).count;
    }
    return calls;
  };
  return {
    meter: provider.getMeter("run-queue-bench"),
    calls: async () => (await total()) - baseline,
    reset: async () => {
      baseline = await total();
    },
  };
}

/**
 * The capped tenant's runs complete: each takes WAKE_RUN_MS, so its gate frees a slot
 * GATE_PER_KEY times per run duration. It has `blocked` sessions queued behind the cap and
 * new runs arriving for them at its maximum throughput, while light tenants arrive at
 * ARRIVAL_RATE and are acknowledged at once. Everything runs on the queue's own machinery
 * at LIVE settings.
 */
async function runWakeScenario(redisContainer: any, blocked: number) {
  const dequeues = dequeueCallCounter();
  const queue = createQueue(redisContainer, true, dequeues.meter);
  try {
    await queue.redis.flushdb();
    await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, GATE, GATE_PER_KEY);
    await dequeues.reset();
    const cappedMaxPerSec = GATE_PER_KEY / (WAKE_RUN_MS / 1000);

    const t0 = Date.now() - 600_000;
    for (let i = 0; i < blocked; i++) {
      for (let r = 0; r < 2; r++) {
        await enqueue(queue, `a-${i}-seed${r}`, `tA-s${i}`, "tA", t0 + i * 10 + r);
      }
    }

    // Hold the pool's first runs, unacknowledged, so the backlog ages behind a full pool.
    const held: string[] = [];
    let aged = {};
    if (AGE_MS > 0) {
      const holdDeadline = Date.now() + 60_000;
      while (held.length < GATE_PER_KEY) {
        if (Date.now() > holdDeadline) throw new Error(`only ${held.length} runs were admitted`);
        const popped = await queue.dequeueMessageFromWorkerQueue("bench", "main", {
          blockingPop: true,
          blockingPopTimeoutSeconds: 5,
        });
        if (popped) held.push(popped.messageId);
      }
      await ageBacklog(queue);
      aged = await hintAges(queue);
      await dequeues.reset();
    }

    await queue.redis.call("CONFIG", "RESETSTAT");
    const startedAt = Date.now();
    const endsAt = startedAt + WAKE_SECONDS * 1000;
    const enqueuedAt = new Map<string, number>();
    const lightWaits: number[] = [];
    const freedAt: number[] = [];
    const slotIdle: number[] = [];
    const servedPerSession = new Map<number, number>();
    const firstServeOrder: number[] = [];
    const firstServeWait: number[] = [];
    const pendingAcks: Promise<unknown>[] = [];
    let cappedServed = 0;
    let acks = 0;
    let running = 0;
    let maxRunning = 0;

    const ack = async (messageId: string) => {
      acks++;
      await queue.acknowledgeMessage({
        orgId: env.organization.id,
        environmentId: env.id,
        messageId: messageId,
      });
    };

    const serve = async (messageId: string) => {
      const now = Date.now();
      if (!messageId.startsWith("a-")) {
        lightWaits.push(now - enqueuedAt.get(messageId)!);
        enqueuedAt.delete(messageId);
        await ack(messageId);
        return;
      }
      cappedServed++;
      running++;
      maxRunning = Math.max(maxRunning, running);
      const freed = freedAt.shift();
      if (freed !== undefined) slotIdle.push(now - freed);
      const session = Number(messageId.split("-")[1]);
      if (!servedPerSession.has(session)) {
        firstServeOrder.push(session);
        firstServeWait.push(now - startedAt);
      }
      servedPerSession.set(session, (servedPerSession.get(session) ?? 0) + 1);
      pendingAcks.push(
        sleep(WAKE_RUN_MS).then(async () => {
          await ack(messageId);
          running--;
          freedAt.push(Date.now());
        })
      );
    };

    for (const id of held) pendingAcks.push(ack(id).then(() => freedAt.push(Date.now())));

    const arrivals = (async () => {
      let light = 0;
      let capped = 0;
      while (Date.now() < endsAt) {
        const elapsed = (Date.now() - startedAt) / 1000;
        while (light < Math.floor(elapsed * ARRIVAL_RATE)) {
          const tenant = (light % TENANTS) + 1;
          const session = Math.floor(light / TENANTS) % LIGHT_SESSIONS_PER_TENANT;
          const runId = `l-${light}`;
          enqueuedAt.set(runId, Date.now());
          await enqueue(queue, runId, `t${tenant}-s${session}`, `t${tenant}`, Date.now(), false);
          light++;
        }
        while (capped < Math.floor(elapsed * cappedMaxPerSec)) {
          const session = capped % blocked;
          await enqueue(
            queue,
            `a-${session}-x${capped}`,
            `tA-s${session}`,
            "tA",
            Date.now(),
            false
          );
          capped++;
        }
        await sleep(5);
      }
      return light;
    })();

    const consumer = (async () => {
      while (Date.now() < endsAt) {
        const popped = await queue.dequeueMessageFromWorkerQueue("bench", "main", {
          blockingPop: true,
          blockingPopTimeoutSeconds: 1,
        });
        if (popped) await serve(popped.messageId);
      }
    })();

    const [lightSent] = await Promise.all([arrivals, consumer]);
    const side = await redisSide(queue);
    await Promise.all(pendingAcks);

    let newestSeen = -1;
    let outOfOrder = 0;
    for (const session of firstServeOrder) {
      if (session < newestSeen) outOfOrder++;
      newestSeen = Math.max(newestSeen, session);
    }
    const perSession = [...servedPerSession.values()];
    return {
      skipAhead: SKIP_AHEAD,
      blocked,
      cappedServedPerSec: round(cappedServed / WAKE_SECONDS),
      cappedMaxPerSec,
      cappedMaxRunning: maxRunning,
      slotIdleP50Ms: percentile(slotIdle, 0.5),
      slotIdleP95Ms: percentile(slotIdle, 0.95),
      slotIdleMaxMs: slotIdle.length ? Math.max(...slotIdle) : 0,
      sessionsServed: perSession.length,
      maxServedPerSession: perSession.length ? Math.max(...perSession) : 0,
      firstServesOutOfOrderPct: round((outOfOrder / (firstServeOrder.length || 1)) * 100),
      lastFirstServeSec: round((firstServeWait.at(-1) ?? 0) / 1000),
      lightSent,
      lightUnserved: lightSent - lightWaits.length,
      lightWaitP50Ms: percentile(lightWaits, 0.5),
      lightWaitP95Ms: percentile(lightWaits, 0.95),
      lightWaitMaxMs: lightWaits.length ? Math.max(...lightWaits) : 0,
      dequeueCallsPerSec: round((await dequeues.calls()) / WAKE_SECONDS),
      acksPerSec: round(acks / WAKE_SECONDS),
      redisCmdsPerSec: Math.round(side.commands / WAKE_SECONDS),
      redisCmdsPerServedRun: Math.round(side.commands / (cappedServed + lightWaits.length || 1)),
      scriptUsPerSec: Math.round(side.scriptUsec / WAKE_SECONDS),
      ...aged,
    };
  } finally {
    await queue.quit();
  }
}

/**
 * The releaser and the waiters are on different queues that share the gate. Five runs on
 * QUEUE hold the cap; sessions on OTHER_QUEUE wait behind it and nothing else touches that
 * queue. Each holder is acknowledged in turn and the time until a waiting run is handed to
 * a worker is recorded. Admitted waiters are never acknowledged, so every sample is a slot
 * freed from the other queue.
 */
async function runCrossQueueScenario(redisContainer: any) {
  const queue = createQueue(redisContainer, true);
  try {
    await queue.redis.flushdb();
    await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, OTHER_QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, GATE, GATE_PER_KEY);
    const pop = (seconds: number) =>
      queue.dequeueMessageFromWorkerQueue("bench", "main", {
        blockingPop: true,
        blockingPopTimeoutSeconds: seconds,
      });

    const t0 = Date.now() - 600_000;
    for (let i = 0; i < GATE_PER_KEY; i++) {
      await enqueue(queue, `hold-${i}`, `tA-hold-${i}`, "tA", t0 + i, false);
    }
    const holders: string[] = [];
    while (holders.length < GATE_PER_KEY) {
      const popped = await pop(5);
      if (!popped) throw new Error("holders were not admitted");
      holders.push(popped.messageId);
    }
    for (let i = 0; i < 20; i++) {
      await enqueue(queue, `w-${i}`, `tA-w${i}`, "tA", t0 + 100 + i, false, OTHER_QUEUE);
    }
    await (AGE_MS ? ageBacklog(queue) : sleep(3_000));
    const aged = await hintAges(queue);

    const waits: number[] = [];
    for (const holder of holders) {
      const releasedAt = Date.now();
      await queue.acknowledgeMessage({
        orgId: env.organization.id,
        environmentId: env.id,
        messageId: holder,
      });
      const popped = await pop(30);
      waits.push(popped ? Date.now() - releasedAt : -1);
      await sleep(Math.max(0, 7_000 - (Date.now() - releasedAt)));
    }
    return {
      skipAhead: SKIP_AHEAD,
      samples: waits.join(","),
      waitMinMs: Math.min(...waits),
      waitMedianMs: percentile(waits, 0.5),
      waitMaxMs: Math.max(...waits),
      ...aged,
    };
  } finally {
    await queue.quit();
  }
}

/**
 * Cost of a large blocked backlog once it has settled. One tenant sits at its gate cap
 * with STEADY_PARKED sessions queued behind it and never frees a slot; light tenants
 * arrive at ARRIVAL_RATE and are acknowledged at once. Script calls and Redis commands
 * are sampled over a 60s window after a 30s warm-up.
 */
async function runSteadyScenario(redisContainer: any) {
  await seedBlockedTenant(redisContainer, STEADY_PARKED);
  const dequeues = dequeueCallCounter();
  const queue = createQueue(redisContainer, true, dequeues.meter);
  try {
    const enqueuedAt = new Map<string, number>();
    let waits: number[] = [];
    const startedAt = Date.now();
    const windows = [{ name: "settled", from: Number(process.env.BENCH_STEADY_FROM_MS ?? 30_000) }];
    const endsAt = startedAt + windows.at(-1)!.from + 60_000;

    const arrivals = (async () => {
      let sent = 0;
      while (Date.now() < endsAt) {
        const due = Math.floor(((Date.now() - startedAt) / 1000) * ARRIVAL_RATE);
        while (sent < due) {
          const tenant = (sent % TENANTS) + 1;
          const session = Math.floor(sent / TENANTS) % LIGHT_SESSIONS_PER_TENANT;
          const runId = `l-${sent}`;
          enqueuedAt.set(runId, Date.now());
          await enqueue(queue, runId, `t${tenant}-s${session}`, `t${tenant}`, Date.now(), false);
          sent++;
        }
        await sleep(5);
      }
    })();

    const consumer = (async () => {
      while (Date.now() < endsAt) {
        const popped = await queue.dequeueMessageFromWorkerQueue("bench", "main", {
          blockingPop: true,
          blockingPopTimeoutSeconds: 1,
        });
        if (!popped) continue;
        if (popped.messageId.startsWith("a-")) {
          throw new Error(`benchmark invariant broken: ${popped.messageId} passed a full gate`);
        }
        waits.push(Date.now() - enqueuedAt.get(popped.messageId)!);
        enqueuedAt.delete(popped.messageId);
        await queue.acknowledgeMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: popped.messageId,
        });
      }
    })();

    const results: Array<Record<string, number | string | boolean>> = [];
    for (const window of windows) {
      await sleep(Math.max(0, startedAt + window.from - Date.now()));
      await queue.redis.call("CONFIG", "RESETSTAT");
      await dequeues.reset();
      waits = [];
      await sleep(60_000);
      const side = await redisSide(queue);
      const parked = (await queue.redis.keys(`${KEY_PREFIX}*ckHint:*`)).length;
      // KEYS returns prefixed names; strip the prefix because ioredis adds it back on ZCOUNT.
      const ckIndexKeys = (await queue.redis.keys(`${KEY_PREFIX}*:ckIndex`)).map((k: string) =>
        k.slice(KEY_PREFIX.length)
      );
      const now = Date.now();
      let ckDue = 0;
      let ckTotal = 0;
      for (const k of ckIndexKeys) {
        ckDue += Number(await queue.redis.zcount(k, "-inf", now));
        ckTotal += Number(await queue.redis.zcard(k));
      }
      const perSec = Object.fromEntries(
        [
          "exists",
          "zadd",
          "zrangebyscore",
          "zrange",
          "get",
          "scard",
          "sismember",
          "set",
          "evalsha",
        ].map((name) => [`${name}PerSec`, round((side.calls[name] ?? 0) / 60)])
      );
      results.push({
        skipAhead: SKIP_AHEAD,
        window: window.name,
        blocked: STEADY_PARKED,
        parked,
        dequeueCallsPerSec: round((await dequeues.calls()) / 60),
        redisCmdsPerSec: Math.round(side.commands / 60),
        scriptUsPerSec: Math.round(side.scriptUsec / 60),
        lightServedPerSec: round(waits.length / 60),
        lightWaitP50Ms: percentile(waits, 0.5),
        lightWaitP95Ms: percentile(waits, 0.95),
        ...perSec,
        ckIndexKeys: ckIndexKeys.join(","),
        ckDue,
        ckTotal,
      });
    }
    await Promise.all([arrivals, consumer]);
    return results;
  } finally {
    await queue.quit();
  }
}

// Diagnostic tracing for the many-pools run (BENCH_POOLS_TRACE=1): every ck dequeue script
// call with its caller, and periodic Redis state dumps for waiters not yet served.
const TRACE = process.env.BENCH_POOLS_TRACE === "1";

function recordScriptCalls(queue: any) {
  const calls: Array<{ t: number; via: string; n: number; q: string }> = [];
  queue.__benchScriptCalls = calls;
  queue.__benchDumps = [];
  // Both the base script and, while gate parking is on, its parking variant.
  for (const name of [
    "dequeueMessagesFromCkQueueTracked",
    "dequeueMessagesFromCkQueueTrackedGatePark",
  ]) {
    if (typeof queue.redis[name] !== "function") continue;
    const orig = queue.redis[name].bind(queue.redis);
    queue.redis[name] = async (...args: any[]) => {
      const stack = new Error().stack ?? "";
      const via = stack.includes("processQueueForWorkerQueue")
        ? "job"
        : stack.includes("testDequeueFromMasterQueue")
          ? "test"
          : stack.includes("processMasterQueueShard")
            ? "master"
            : "other";
      const reply = await orig(...args);
      calls.push({ t: Date.now(), via, n: (reply?.[0]?.length ?? 0) / 3, q: String(args[13]) });
      return reply;
    };
  }
}

async function dumpKeys(queue: any, patterns: string[], now: number) {
  const out: Record<string, unknown> = {};
  for (const pattern of patterns) {
    for (const full of await queue.redis.keys(`${KEY_PREFIX}${pattern}`)) {
      const k = full.slice(KEY_PREFIX.length);
      const type = await queue.redis.type(k);
      if (type === "zset") {
        const raw: string[] = await queue.redis.zrange(k, 0, 20, "WITHSCORES");
        const card = await queue.redis.zcard(k);
        const items: string[] = [];
        for (let i = 0; i < raw.length; i += 2) {
          const score = Number(raw[i + 1]);
          // Scores near now are timestamps: show them relative to now.
          items.push(
            `${raw[i]}@${Math.abs(score - now) < 1e9 ? `now${score >= now ? "+" : ""}${score - now}ms` : score}`
          );
        }
        out[k] = { zcard: card, first: items };
      } else if (type === "set") {
        out[k] = {
          scard: await queue.redis.scard(k),
          members: await queue.redis.srandmember(k, 5),
        };
      } else if (type === "string") {
        const v: string = await queue.redis.get(k);
        out[k] = v.length > 200 ? `${v.slice(0, 200)}...` : v;
      } else if (type === "list") {
        out[k] = { llen: await queue.redis.llen(k) };
      } else {
        out[k] = type;
      }
    }
  }
  return out;
}

/** Every 2s until done(): state of up to three released-but-unserved waiters. */
async function traceUnserved(
  queue: any,
  freedAt: Map<number, number>,
  servedAt: Map<number, number>,
  releasesDoneAt: () => number,
  done: () => boolean
) {
  const calls = queue.__benchScriptCalls as Array<{ t: number; via: string; n: number }>;
  let lastCallIdx = 0;
  while (!done()) {
    await sleep(2_000);
    const endAt = releasesDoneAt();
    if (!endAt) continue;
    const now = Date.now();
    const unserved = [...freedAt.keys()].filter(
      (p) => !servedAt.has(p) && now - freedAt.get(p)! > 2_000
    );
    const newCalls = calls.slice(lastCallIdx);
    lastCallIdx = calls.length;
    const byVia: Record<string, number> = {};
    for (const c of newCalls)
      byVia[`${c.via}${c.n > 0 ? "+served" : ""}`] =
        (byVia[`${c.via}${c.n > 0 ? "+served" : ""}`] ?? 0) + 1;
    const cooloff = [...queue._queueCooloffStates.entries()].map(([q, s]: [string, any]) => ({
      q,
      ...s,
      ...(s.cooloffExpiresAt ? { expiresInMs: s.cooloffExpiresAt - now } : {}),
    }));
    const dump: Record<string, unknown> = {
      sinceReleasesEndSec: round((now - endAt) / 1000),
      unservedCount: unserved.length,
      unserved: unserved.slice(0, 10),
      scriptCallsSinceLastDump: byVia,
      cooloff,
    };
    if (unserved.length > 0) {
      const patterns = [
        `*masterQueue*`,
        `*bench-task:ckIndex`,
        `*bench-task:concurrency`,
        `*bench-task:groupConcurrency`,
        `*e-bench:currentConcurrency`,
        `*e-bench:concurrency`,
        `*workerQueue*`,
      ];
      for (const p of unserved.slice(0, 3)) {
        patterns.push(
          `*:ck:s${p}`,
          `*:ck:s${p}:*`,
          `*:ckHint:s${p}`,
          `*:ck:k${p}:*`,
          `*:message:w-${p}`
        );
      }
      dump.keys = await dumpKeys(queue, patterns, now);
    }
    // BENCH_POOLS_SET_ENV_LIMIT_AFTER_MS: probe the selection strategy, then write the env limit key.
    const setEnvLimitAfter = Number(process.env.BENCH_POOLS_SET_ENV_LIMIT_AFTER_MS ?? -1);
    if (setEnvLimitAfter >= 0 && !queue.__benchEnvLimitSet && now - endAt >= setEnvLimitAfter) {
      const masterKey = keys.masterQueueKeyForShard(
        keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT)
      );
      const selected = await queue.queueSelectionStrategy.distributeFairQueuesFromParentQueue(
        masterKey,
        "bench-probe"
      );
      dump.probeBeforeEnvLimit = {
        envsSelected: selected.length,
        queues: selected.flatMap((e: any) => e.queues),
      };
      await queue.updateEnvConcurrencyLimits(env);
      queue.__benchEnvLimitSet = Date.now();
      dump.envLimitSetAtSinceReleasesEndSec = round((Date.now() - endAt) / 1000);
    }
    queue.__benchDumps.push(dump);
    console.log("TRACE", JSON.stringify(dump));
  }
}

/**
 * Many gate pools on one queue, each with one parked sub-queue, as when a gate follows the
 * run's own key. Each pool's slot is held by a run on OTHER_QUEUE; nothing else touches
 * QUEUE. A holder is acknowledged every 100ms, in a scattered order, and the time until
 * the waiter behind it is handed to a worker is recorded.
 */
async function runManyPoolsScenario(redisContainer: any) {
  const dequeues = dequeueCallCounter();
  const queue = createQueue(redisContainer, true, dequeues.meter);
  if (TRACE) recordScriptCalls(queue);
  const sessionGate = "limit/session";
  try {
    await queue.redis.flushdb();
    // Without the env limit key the selection strategy assumes 100 and skips this env.
    if (process.env.BENCH_POOLS_ENV_LIMIT === "1") await queue.updateEnvConcurrencyLimits(env);
    // Admitted waiters are never acknowledged, so QUEUE's limit caps how many can be served.
    await queue.updateQueueConcurrencyLimits(
      env,
      QUEUE,
      Number(process.env.BENCH_POOLS_QUEUE_LIMIT ?? 50)
    );
    await queue.updateQueueConcurrencyLimits(env, OTHER_QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, sessionGate, 1);
    const pop = (seconds: number) =>
      queue.dequeueMessageFromWorkerQueue("bench", "main", {
        blockingPop: true,
        blockingPopTimeoutSeconds: seconds,
      });
    const enqueueOn = async (
      runId: string,
      queueName: string,
      session: string,
      key: string,
      at: number
    ) => {
      const message: InputPayload = {
        runId,
        taskIdentifier: queueName,
        orgId: env.organization.id,
        projectId: env.project.id,
        environmentId: env.id,
        environmentType: env.type,
        queue: queueName,
        concurrencyKey: session,
        timestamp: at,
        attempt: 0,
        gates: [{ queue: sessionGate, concurrencyKey: key }],
      };
      await queue.enqueueMessage({ env, message, workerQueue: "main" });
    };

    const t0 = Date.now() - 600_000;
    for (let i = 0; i < POOLS; i++) {
      await enqueueOn(
        `hold-${i}`,
        POOLS_HOLDERS_SAME ? QUEUE : OTHER_QUEUE,
        `h${i}`,
        `k${i}`,
        t0 + i
      );
    }
    for (let admitted = 0; admitted < POOLS; admitted++) {
      if (!(await pop(10))) throw new Error(`only ${admitted} holders were admitted`);
    }
    for (let i = 0; i < POOLS; i++) {
      await enqueueOn(`w-${i}`, QUEUE, `s${i}`, `k${i}`, t0 + 1000 + i);
    }
    await (AGE_MS ? ageBacklog(queue) : sleep(8_000));
    const aged = await hintAges(queue);
    // Waiters hinted at release carry their block age; the rest retry as if newly blocked.
    const hinted = new Set<number>(
      (await queue.redis.keys(`${KEY_PREFIX}*:ckHint:s*`)).map((k: string) =>
        Number(k.split(":ckHint:s")[1])
      )
    );
    const hintedWaits: number[] = [];
    const unhintedWaits: number[] = [];

    await queue.redis.call("CONFIG", "RESETSTAT");
    await dequeues.reset();
    const startedAt = Date.now();
    const freedAt = new Map<number, number>();
    const waits: number[] = [];
    const releases = Math.min(POOLS, Number(process.env.BENCH_POOLS_RELEASES ?? POOLS));
    const releasing = (async () => {
      for (let n = 0; n < releases; n++) {
        const pool = (n * 197) % POOLS;
        freedAt.set(pool, Date.now());
        await queue.acknowledgeMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: `hold-${pool}`,
        });
        await sleep(100);
      }
    })();
    const deadline =
      startedAt + releases * 100 + Number(process.env.BENCH_POOLS_DRAIN_MS ?? 30_000);
    const servedAt = new Map<number, number>();
    let releasesDoneAt = 0;
    void releasing.then(() => (releasesDoneAt = Date.now()));
    const tracer = TRACE
      ? traceUnserved(
          queue,
          freedAt,
          servedAt,
          () => releasesDoneAt,
          () => waits.length >= releases || Date.now() >= deadline
        )
      : null;
    while (waits.length < releases && Date.now() < deadline) {
      const popped = await pop(1);
      if (!popped) continue;
      const pool = Number(popped.messageId.split("-")[1]);
      servedAt.set(pool, Date.now());
      waits.push(Date.now() - freedAt.get(pool)!);
      (hinted.has(pool) ? hintedWaits : unhintedWaits).push(waits.at(-1)!);
    }
    await releasing;
    if (tracer) await tracer;
    if (TRACE) {
      const late = [...freedAt.entries()]
        .map(([pool, freed]) => ({
          pool,
          freedSec: round((freed - startedAt) / 1000),
          waitMs: servedAt.has(pool) ? servedAt.get(pool)! - freed : null,
          servedAfterReleasesEndSec: servedAt.has(pool)
            ? round((servedAt.get(pool)! - releasesDoneAt) / 1000)
            : null,
        }))
        .filter((w) => w.waitMs === null || w.waitMs > 10_500);
      const calls = (queue as any).__benchScriptCalls as Array<{
        t: number;
        via: string;
        n: number;
      }>;
      await mkdir(OUT_DIR, { recursive: true });
      await writeFile(
        join(OUT_DIR, "pools-trace.json"),
        JSON.stringify(
          {
            startedAt,
            releasesDoneAt,
            late,
            scriptCalls: calls.map((c) => ({ ...c, sinceReleasesEndMs: c.t - releasesDoneAt })),
            dumps: (queue as any).__benchDumps,
          },
          null,
          1
        )
      );
      console.log("LATE/UNSERVED", JSON.stringify(late));
    }
    const seconds = (Date.now() - startedAt) / 1000;
    const side = await redisSide(queue);
    return {
      skipAhead: SKIP_AHEAD,
      pools: POOLS,
      holders: POOLS_HOLDERS_SAME ? "same queue" : "other queue",
      released: releases,
      served: waits.length,
      waitP50Ms: percentile(waits, 0.5),
      waitP95Ms: percentile(waits, 0.95),
      waitMaxMs: waits.length ? Math.max(...waits) : 0,
      dequeueCallsPerSec: round((await dequeues.calls()) / seconds),
      redisCmdsPerSec: Math.round(side.commands / seconds),
      scriptUsPerSec: Math.round(side.scriptUsec / seconds),
      ...aged,
      hintedServed: hintedWaits.length,
      hintedWaitP50Ms: percentile(hintedWaits, 0.5),
      hintedWaitP95Ms: percentile(hintedWaits, 0.95),
      hintedWaitMaxMs: hintedWaits.length ? Math.max(...hintedWaits) : 0,
      unhintedServed: unhintedWaits.length,
      unhintedWaitP50Ms: percentile(unhintedWaits, 0.5),
      unhintedWaitP95Ms: percentile(unhintedWaits, 0.95),
      unhintedWaitMaxMs: unhintedWaits.length ? Math.max(...unhintedWaits) : 0,
    };
  } finally {
    await queue.quit();
  }
}

/** Redis main-thread CPU seconds so far (whole-process CPU if the main-thread fields are absent). */
async function redisCpu(queue: any) {
  const info: string = await queue.redis.info("cpu");
  const field = (name: string) => {
    const m = new RegExp(`^${name}:([\\d.]+)`, "m").exec(info);
    return m ? Number(m[1]) : undefined;
  };
  const sys = field("used_cpu_sys_main_thread");
  const user = field("used_cpu_user_main_thread");
  if (sys !== undefined && user !== undefined) return { cpu: sys + user, source: "main_thread" };
  return { cpu: field("used_cpu_sys")! + field("used_cpu_user")!, source: "process" };
}

const STAT_BLOCKED = Number(process.env.BENCH_STAT_BLOCKED ?? 1500);
const STAT_WARMUP_MS = Number(process.env.BENCH_STAT_WARMUP_MS ?? 20_000);
const STAT_WINDOW_MS = Number(process.env.BENCH_STAT_WINDOW_MS ?? 240_000);
const STAT_RELEASES = Number(process.env.BENCH_STAT_RELEASES ?? 200);
// Releases stop this long before the window ends so even a 60s-capped retry is served in it.
const STAT_RELEASE_TAIL_MS = Number(process.env.BENCH_STAT_RELEASE_TAIL_MS ?? 70_000);
const STAT_POLL_MS = Number(process.env.BENCH_STAT_POLL_MS ?? 200);
const STAT_DRAIN_MS = Number(process.env.BENCH_STAT_DRAIN_MS ?? 90_000);
const HINT_TTL_MS = 600_000;
// Gate parking (BENCH_PARK_RATE=50 turns it on); BENCH_STAT_HOLDERS=same puts the pool holders on QUEUE.
const PARK_RATE = Number(process.env.BENCH_PARK_RATE ?? 0);
const PARK_MAX_MS = Number(process.env.BENCH_PARK_MAX_MS ?? 60_000);
const STAT_HOLDER_QUEUE = process.env.BENCH_STAT_HOLDERS === "same" ? QUEUE : OTHER_QUEUE;
// BENCH_STAT_LIVE=1: the window runs on the queue's own sweep, cooloff and processing jobs
// (LIVE settings), not on fixed-interval polls; releases and arrivals schedule processing.
const STAT_LIVE = process.env.BENCH_STAT_LIVE === "1";
// BENCH_STAT_APPEND_RATE: runs a second added behind blocked heads (random blocked keys), so a
// blocked key keeps receiving work while its gate stays full. 0 (default) adds none.
const STAT_APPEND_RATE = Number(process.env.BENCH_STAT_APPEND_RATE ?? 0);

/**
 * A blocked backlog in its stationary state. STAT_BLOCKED sub-queues on QUEUE each hold one
 * run behind its own full gate pool (limit 1, held by a run on OTHER_QUEUE). Hints are then
 * rewritten with ages uniform over 0-600s, the matching remaining TTL, and a ckIndex score of
 * now + uniform(0, delay(age)), so hints expire and are rewritten at their steady rate from the
 * start. Light runs arrive on QUEUE at ARRIVAL_RATE and the shard is dequeued every
 * STAT_POLL_MS. STAT_RELEASES holders of random blocked keys are acknowledged at random times,
 * and the time until the waiter is dequeued is recorded; the served waiter keeps the pool, and
 * a new run queued behind it keeps the blocked count at STAT_BLOCKED.
 */
async function runStationaryScenario(redisContainer: any) {
  const B = STAT_BLOCKED;
  const cap = 1000;
  const dequeues = dequeueCallCounter();
  const queue = createQueue(redisContainer, false, dequeues.meter);
  // Seeding runs on `queue` with no consumers; in live mode the window then runs on `live`.
  let live: any = undefined;
  let liveStarted = false;
  const sessionGate = "limit/session";
  const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);
  const keyed = (runId: string, queueName: string, session: string, key: string, at: number) =>
    queue.enqueueMessage({
      env,
      message: {
        runId,
        taskIdentifier: queueName,
        orgId: env.organization.id,
        projectId: env.project.id,
        environmentId: env.id,
        environmentType: env.type,
        queue: queueName,
        concurrencyKey: session,
        timestamp: at,
        attempt: 0,
        gates: [{ queue: sessionGate, concurrencyKey: key }],
      } satisfies InputPayload,
      workerQueue: "main",
      skipDequeueProcessing: !(STAT_LIVE && liveStarted),
    });
  const inChunks = async (n: number, fn: (i: number) => Promise<unknown>) => {
    for (let i = 0; i < n; i += 200) {
      await Promise.all(Array.from({ length: Math.min(200, n - i) }, (_, j) => fn(i + j)));
    }
  };
  try {
    await queue.redis.flushdb();
    // Without the env limit key the selection strategy assumes 100 and skips this env.
    await queue.updateEnvConcurrencyLimits(env);
    await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, OTHER_QUEUE, 50);
    await queue.updateQueueConcurrencyLimits(env, GATE, GATE_PER_KEY);
    await queue.updateQueueConcurrencyLimits(env, sessionGate, 1);

    const t0 = Date.now() - 600_000;
    await inChunks(B, (i) => keyed(`hold-${i}`, STAT_HOLDER_QUEUE, `h${i}`, `k${i}`, t0 + i));
    let holders = 0;
    for (let pass = 0; holders < B; pass++) {
      if (pass > 50) throw new Error(`only ${holders} of ${B} holders were admitted`);
      holders += (await queue.testDequeueFromMasterQueue(shard, env.id, 1000)).length;
    }
    await inChunks(B, (i) => keyed(`w-${i}-0`, QUEUE, `s${i}`, `k${i}`, t0 + 1000 + i));

    // Read every waiter once so each is blocked and hinted.
    const hintKeys = async () =>
      (await queue.redis.keys(`${KEY_PREFIX}*:ckHint:*`)).map((k: string) =>
        k.slice(KEY_PREFIX.length)
      );
    for (let pass = 0; (await hintKeys()).length < B; pass++) {
      if (pass > 50) throw new Error(`only ${(await hintKeys()).length} of ${B} waiters hinted`);
      const admitted = await queue.testDequeueFromMasterQueue(shard, env.id, 1000);
      if (admitted.length > 0) throw new Error(`hinting admitted ${admitted.length} runs`);
    }

    // Stationary mix: age uniform over the hint's life, remaining TTL and next retry to match.
    // B=0 (the no-backlog floor) has no ckIndex yet; any absent key reads as empty.
    const ckIndexKey =
      (await queue.redis.keys(`${KEY_PREFIX}*bench-task:ckIndex`))[0]?.slice(KEY_PREFIX.length) ??
      "absent";
    const members: string[] = await queue.redis.zrange(ckIndexKey, 0, -1);
    if (members.length !== B) throw new Error(`ckIndex has ${members.length}, expected ${B}`);
    const hintKeyOf: string[] = new Array(B);
    const seededExpiresAt: number[] = new Array(B);
    for (const m of members) hintKeyOf[Number(m.split(":ck:s")[1])] = m.replace(":ck:", ":ckHint:");
    const seedAt = Date.now();
    // A key parks, and so waits for its park or a wake, only if it has a waiter entry: a read
    // below the park rate keeps the 1s retry and records none. Seed a park for those keys only.
    const waiterOf = async (idx: number[]): Promise<boolean[]> => {
      const pipe = queue.redis.pipeline();
      for (const k of idx) {
        const gateBase = hintKeyOf[k]!.split(":queue:")[0] + `:queue:${sessionGate}`;
        pipe.exists(`${gateBase}:ckWaiters:k${k}`);
      }
      return ((await pipe.exec()) as Array<[unknown, number]>).map(([, v]) => Number(v) === 1);
    };
    for (let i = 0; i < B; i += 500) {
      const batch = hintKeyOf.slice(i, i + 500);
      const hasWaiter = await waiterOf(batch.map((_, j) => i + j));
      const raws: Array<string | null> = await queue.redis.mget(...batch);
      const pipe = queue.redis.pipeline();
      raws.forEach((raw, j) => {
        const hint = raw ? JSON.parse(raw) : null;
        if (!Array.isArray(hint) || hint[0] !== `w-${i + j}-0`) {
          throw new Error(`waiter ${i + j} has no usable hint: ${raw}`);
        }
        const age = Math.floor(Math.random() * HINT_TTL_MS);
        hint[5] = seedAt - age;
        seededExpiresAt[i + j] = seedAt + HINT_TTL_MS - age;
        pipe.set(batch[j], JSON.stringify(hint), "PX", HINT_TTL_MS - age);
        // Parking parks every blocked key for about B/PARK_RATE, whatever its age.
        // Switched off, a blocked key is on the 1s retry like today, however parking is installed.
        const delay =
          PARK_RATE && process.env.BENCH_PARK_ACTIVE !== "0"
            ? hasWaiter[j]
              ? Math.min(PARK_MAX_MS, Math.max(1000, Math.floor((B * 1000) / PARK_RATE)))
              : 1000
            : Math.min(cap, Math.max(1000, Math.floor(age / 6)));
        const member = batch[j]!.replace(":ckHint:", ":ck:");
        pipe.zadd(ckIndexKey, "XX", seedAt + Math.floor(Math.random() * delay), member);
      });
      await pipe.exec();
    }

    if (STAT_LIVE) {
      live = createQueue(redisContainer, true, dequeues.meter);
      liveStarted = true;
    }
    const active = live ?? queue;

    const startedAt = Date.now();
    const windowStart = startedAt + STAT_WARMUP_MS;
    const windowEnd = windowStart + STAT_WINDOW_MS;
    const releaseAt = Array.from(
      { length: STAT_RELEASES },
      () => windowStart + Math.random() * (STAT_WINDOW_MS - STAT_RELEASE_TAIL_MS)
    ).sort((a, b) => a - b);

    const releasable = Array.from({ length: B }, (_, i) => i);
    const released = new Set<number>();
    const freedAt = new Map<string, number>();
    const releaseWaits: number[] = [];
    const releaseAges: number[] = [];
    let releasedNoHint = 0;
    const lightEnqueuedAt = new Map<string, number>();
    const lightWaits: number[] = [];
    let polls = 0;
    let pollsInWindow = 0;
    let lightInWindowUnserved = 0;

    const arrivals = (async () => {
      let sent = 0;
      while (Date.now() < windowEnd) {
        const due = Math.floor(((Date.now() - startedAt) / 1000) * ARRIVAL_RATE);
        while (sent < due) {
          const tenant = (sent % TENANTS) + 1;
          const session = Math.floor(sent / TENANTS) % LIGHT_SESSIONS_PER_TENANT;
          const runId = `l-${sent}`;
          lightEnqueuedAt.set(runId, Date.now());
          await enqueue(
            active,
            runId,
            `t${tenant}-s${session}`,
            `t${tenant}`,
            Date.now(),
            !STAT_LIVE
          );
          sent++;
        }
        await sleep(5);
      }
    })();

    // Runs added behind blocked heads. They stay behind the head (and, once it is served,
    // behind the run that keeps its pool), so none is ever admitted.
    let appended = 0;
    const appending = (async () => {
      if (!STAT_APPEND_RATE || B === 0) return;
      while (Date.now() < windowEnd) {
        const due = Math.floor(((Date.now() - startedAt) / 1000) * STAT_APPEND_RATE);
        while (appended < due) {
          const i = Math.floor(Math.random() * B);
          await keyed(`x-${i}-${appended}`, QUEUE, `s${i}`, `k${i}`, Date.now());
          appended++;
        }
        await sleep(5);
      }
    })();

    const releasing = (async () => {
      for (const at of releaseAt) {
        await sleep(Math.max(0, at - Date.now()));
        const pick = Math.floor(Math.random() * releasable.length);
        const i = releasable[pick]!;
        releasable[pick] = releasable.at(-1)!;
        releasable.pop();
        released.add(i);
        const raw: string | null = await queue.redis.get(hintKeyOf[i]);
        const hint = raw ? JSON.parse(raw) : null;
        if (hint) releaseAges.push(Date.now() - hint[5]);
        else releasedNoHint++;
        freedAt.set(`w-${i}-0`, Date.now());
        await active.acknowledgeMessage(
          { orgId: env.organization.id, environmentId: env.id, messageId: `hold-${i}` },
          {
            skipDequeueProcessing: !STAT_LIVE,
          }
        );
      }
    })();

    const drainUntil = windowEnd + STAT_DRAIN_MS;
    const poller = (async () => {
      let nextPollAt = startedAt;
      while (
        Date.now() < windowEnd ||
        (Date.now() < drainUntil &&
          (freedAt.size > 0 || releaseWaits.length < STAT_RELEASES || lightEnqueuedAt.size > 0))
      ) {
        let items: any[];
        if (STAT_LIVE) {
          const popped = await active.dequeueMessageFromWorkerQueue("bench", "main", {
            blockingPop: true,
            blockingPopTimeoutSeconds: 1,
          });
          items = popped ? [popped] : [];
        } else {
          await sleep(Math.max(0, nextPollAt - Date.now()));
          nextPollAt = Math.max(nextPollAt + STAT_POLL_MS, Date.now());
          items = await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
        }
        const inWindow = Date.now() >= windowStart && Date.now() < windowEnd;
        polls++;
        if (inWindow) pollsInWindow++;
        const now = Date.now();
        await Promise.all(
          items.map(async (item: any) => {
            const id: string = item.messageId;
            if (id.startsWith("l-")) {
              const enq = lightEnqueuedAt.get(id)!;
              lightEnqueuedAt.delete(id);
              if (enq >= windowStart && enq < windowEnd) lightWaits.push(now - enq);
              await active.acknowledgeMessage(
                { orgId: env.organization.id, environmentId: env.id, messageId: id },
                {
                  skipDequeueProcessing: !STAT_LIVE,
                }
              );
              return;
            }
            const freed = freedAt.get(id);
            if (freed === undefined) {
              throw new Error(`benchmark invariant broken: ${id} passed a full gate`);
            }
            freedAt.delete(id);
            releaseWaits.push(now - freed);
            // The waiter keeps the pool; a new run behind it keeps the key blocked.
            const i = Number(id.split("-")[1]);
            await keyed(`w-${i}-1`, QUEUE, `s${i}`, `k${i}`, now);
          })
        );
      }
    })();

    await sleep(Math.max(0, windowStart - Date.now()));
    await queue.redis.call("CONFIG", "RESETSTAT");
    await dequeues.reset();
    const cpu0 = await redisCpu(queue);
    const t0w = Date.now();
    await sleep(Math.max(0, windowStart + STAT_WINDOW_MS / 2 - Date.now()));
    const cpu1 = await redisCpu(queue);
    const side1 = await redisSide(queue);
    const calls1 = await dequeues.calls();
    const t1w = Date.now();
    await sleep(Math.max(0, windowEnd - Date.now()));
    const cpu2 = await redisCpu(queue);
    const side2 = await redisSide(queue);
    const calls2 = await dequeues.calls();
    const t2w = Date.now();
    const waitersKeys: string[] = (await queue.redis.keys(`${KEY_PREFIX}*aiters*`)).map(
      (k: string) => k.slice(KEY_PREFIX.length)
    );
    let waitersMembers = 0;
    let waitersBytes = 0;
    for (let j = 0; j < waitersKeys.length; j += 500) {
      const pipe = queue.redis.pipeline();
      for (const k of waitersKeys.slice(j, j + 500)) {
        pipe.zcard(k);
        pipe.memory("USAGE", KEY_PREFIX + k);
      }
      for (const [i, [, v]] of ((await pipe.exec()) as Array<[unknown, number]>).entries()) {
        if (i % 2 === 0) waitersMembers += Number(v);
        else waitersBytes += Number(v);
      }
    }

    // A never-released key's hint written at or after windowStart replaced an expired one.
    const tracked = Array.from({ length: B }, (_, i) => i).filter((i) => !released.has(i));
    let rewrites = 0;
    let expiredNotRewritten = 0;
    let wrongHead = 0;
    for (let j = 0; j < tracked.length; j += 500) {
      const idx = tracked.slice(j, j + 500);
      const raws: Array<string | null> = await queue.redis.mget(...idx.map((i) => hintKeyOf[i]));
      raws.forEach((raw, k) => {
        const hint = raw ? JSON.parse(raw) : null;
        if (!hint) expiredNotRewritten++;
        else if (hint[0] !== `w-${idx[k]}-0`) wrongHead++;
        else if (hint[5] >= windowStart) rewrites++;
      });
    }
    const expectedExpiries = tracked.filter(
      (i) => seededExpiresAt[i]! >= windowStart && seededExpiresAt[i]! < windowEnd
    ).length;

    await Promise.all([arrivals, releasing, poller, appending]);
    lightInWindowUnserved = [...lightEnqueuedAt.values()].filter(
      (t) => t >= windowStart && t < windowEnd
    ).length;

    const secs = (t2w - t0w) / 1000;
    const h1 = (t1w - t0w) / 1000;
    const h2 = (t2w - t1w) / 1000;
    const pct = (cpuSec: number, s: number) => round((cpuSec / s) * 100);
    const perSec = Object.fromEntries(
      [
        "exists",
        "zadd",
        "zrangebyscore",
        "get",
        "scard",
        "sismember",
        "set",
        "del",
        "evalsha",
        "zpopmin",
        "zcount",
        "zscore",
      ].map((name) => [`${name}PerSec`, round((side2.calls[name] ?? 0) / secs)])
    );
    return {
      skipAhead: SKIP_AHEAD,
      readMultiplier: Number(process.env.BENCH_READ_MULTIPLIER ?? 10),
      capMs: cap,
      parkRate: PARK_RATE,
      parkMaxMs: PARK_RATE ? PARK_MAX_MS : 0,
      holders: STAT_HOLDER_QUEUE === QUEUE ? "same" : "other",
      appendRate: STAT_APPEND_RATE,
      appended,
      live: STAT_LIVE,
      sweepMs: STAT_LIVE ? LIVE.masterQueueConsumersIntervalMs : 0,
      cooloffMs: STAT_LIVE ? LIVE.masterQueueCooloffPeriodMs : 0,
      cooloffCount: STAT_LIVE ? LIVE.masterQueueCooloffCountThreshold : 0,
      blocked: B,
      windowSec: round(secs),
      cpuSource: cpu0.source,
      redisCpuPct: pct(cpu2.cpu - cpu0.cpu, secs),
      redisCpuPctH1: pct(cpu1.cpu - cpu0.cpu, h1),
      redisCpuPctH2: pct(cpu2.cpu - cpu1.cpu, h2),
      redisCmdsPerSec: Math.round(side2.commands / secs),
      redisCmdsPerSecH1: Math.round(side1.commands / h1),
      redisCmdsPerSecH2: Math.round((side2.commands - side1.commands) / h2),
      scriptUsPerSec: Math.round(side2.scriptUsec / secs),
      scriptUsPerSecH1: Math.round(side1.scriptUsec / h1),
      scriptUsPerSecH2: Math.round((side2.scriptUsec - side1.scriptUsec) / h2),
      dequeueCallsPerSec: round(calls2 / secs),
      dequeueCallsPerSecH1: round(calls1 / h1),
      pollsPerSec: round(pollsInWindow / secs),
      released: released.size,
      served: releaseWaits.length,
      unserved: freedAt.size,
      startDelayP50Ms: percentile(releaseWaits, 0.5),
      startDelayP95Ms: percentile(releaseWaits, 0.95),
      startDelayMaxMs: releaseWaits.length ? Math.max(...releaseWaits) : 0,
      releasedHintAgeMinMs: releaseAges.length ? Math.min(...releaseAges) : 0,
      releasedHintAgeP50Ms: percentile(releaseAges, 0.5),
      releasedHintAgeMaxMs: releaseAges.length ? Math.max(...releaseAges) : 0,
      releasedNoHint,
      lightServed: lightWaits.length,
      lightInWindowUnserved,
      lightWaitP50Ms: percentile(lightWaits, 0.5),
      lightWaitP95Ms: percentile(lightWaits, 0.95),
      lightWaitMaxMs: lightWaits.length ? Math.max(...lightWaits) : 0,
      hintRewrites: rewrites,
      hintRewritesPerSec: round(rewrites / secs),
      expectedRewritesPerSec: round(tracked.length / (HINT_TTL_MS / 1000)),
      seededExpiriesInWindow: expectedExpiries,
      hintExpiredNotRewritten: expiredNotRewritten,
      hintWrongHead: wrongHead,
      polls,
      waitersKeys: waitersKeys.length,
      waitersMembers,
      waitersBytes,
      ...perSec,
    };
  } finally {
    await live?.quit();
    await queue.quit();
  }
}

describe("run-queue gate-blocked variants benchmark", () => {
  redisTest("a stationary blocked backlog", async ({ redisContainer }) => {
    const result = await runStationaryScenario(redisContainer);
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-stationary.json");
    await writeFile(outPath, JSON.stringify({ results: [result] }, null, 2));
    console.log("RESULT", JSON.stringify(result));
    console.log(`wrote ${outPath}`);
  });
  redisTest("a keyed gate at its cap blocking many variants", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    for (const interval of INTERVALS) {
      for (const blocked of BLOCKED) {
        results.push(await runScenario(redisContainer, blocked, interval));
      }
    }

    const summary = {
      config: {
        maxCount: MAX_COUNT,
        gatePerKey: GATE_PER_KEY,
        tenants: TENANTS,
        lightSessions: TENANTS * LIGHT_SESSIONS_PER_TENANT,
        lightRunsPerSession: LIGHT_RUNS_PER_SESSION,
        heavyRuns: HEAVY_RUNS,
        fairnessCalls: FAIRNESS_CALLS,
        maxSeconds: MAX_SECONDS,
      },
      results,
    };
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-blocked-variants.json");
    await writeFile(outPath, JSON.stringify(summary, null, 2));
    console.table(results);
    console.log(`wrote ${outPath}`);
  });

  redisTest(
    "commands per acknowledgement, by waiters on the released gate",
    async ({ redisContainer }) => {
      const results: Array<Record<string, number | string | boolean>> = [];
      for (const waiters of [0, 1, 10]) {
        const queue = createQueue(redisContainer);
        try {
          await queue.redis.flushdb();
          await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
          await queue.updateQueueConcurrencyLimits(env, GATE, 1);
          const shard = keys.masterQueueShardForEnvironment(env.id, SHARD_COUNT);
          const t0 = Date.now() - 600_000;
          await enqueue(queue, "holder", "tA-hold", "tA", t0);
          await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
          for (let i = 0; i < waiters; i++) {
            await enqueue(queue, `a-blocked-${i}`, `tA-s${i}`, "tA", t0 + 1 + i);
          }
          await queue.testDequeueFromMasterQueue(shard, env.id, MAX_COUNT);
          await queue.redis.call("CONFIG", "RESETSTAT");
          await queue.acknowledgeMessage(
            { orgId: env.organization.id, environmentId: env.id, messageId: "holder" },
            {
              skipDequeueProcessing: true,
            }
          );
          const side = await redisSide(queue);
          results.push({
            skipAhead: SKIP_AHEAD,
            waiters,
            ackCommands: side.commands,
            ackScriptUs: side.scriptUsec,
          });
        } finally {
          await queue.quit();
        }
      }
      await mkdir(OUT_DIR, { recursive: true });
      const outPath = join(OUT_DIR, "run-queue-gate-release-cost.json");
      await writeFile(outPath, JSON.stringify({ results }, null, 2));
      console.table(results);
      console.log(`wrote ${outPath}`);
    }
  );

  redisTest("fresh arrivals behind a keyed gate at its cap", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    for (const live of process.env.BENCH_ARRIVAL_PACING === "live" ? [true] : [false, true]) {
      for (const blocked of ARRIVAL_BLOCKED) {
        results.push(await runArrivalScenario(redisContainer, blocked, live));
      }
    }

    const summary = {
      config: {
        maxCount: MAX_COUNT,
        gatePerKey: GATE_PER_KEY,
        lightSessions: TENANTS * LIGHT_SESSIONS_PER_TENANT,
        arrivalRatePerSecond: ARRIVAL_RATE,
        seconds: ARRIVAL_SECONDS,
        fixedPollMs: ARRIVAL_POLL_MS,
        live: { ...LIVE, shardCount: SHARD_COUNT },
      },
      results,
    };
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-blocked-arrivals.json");
    await writeFile(outPath, JSON.stringify(summary, null, 2));
    console.table(results);
    console.log(`wrote ${outPath}`);
  });
  redisTest("a capped tenant whose runs complete", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    for (const blocked of WAKE_BLOCKED) {
      results.push(await runWakeScenario(redisContainer, blocked));
    }
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-wake.json");
    await writeFile(
      outPath,
      JSON.stringify(
        {
          config: {
            gatePerKey: GATE_PER_KEY,
            cappedRunMs: WAKE_RUN_MS,
            lightArrivalRatePerSecond: ARRIVAL_RATE,
            seconds: WAKE_SECONDS,
            live: { ...LIVE, shardCount: SHARD_COUNT },
          },
          results,
        },
        null,
        2
      )
    );
    console.table(results);
    console.log(`wrote ${outPath}`);
  });

  redisTest("a freed slot reaching a waiter on another queue", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    results.push(await runCrossQueueScenario(redisContainer));
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-cross-queue.json");
    await writeFile(outPath, JSON.stringify({ results }, null, 2));
    console.table(results);
    console.log(`wrote ${outPath}`);
  });
  redisTest("a settled backlog of blocked sub-queues", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    results.push(...(await runSteadyScenario(redisContainer)));
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-steady.json");
    await writeFile(outPath, JSON.stringify({ results }, null, 2));
    console.table(results);
    console.log(`wrote ${outPath}`);
  });
  redisTest("many gate pools with capacity freed on another queue", async ({ redisContainer }) => {
    const results: Array<Record<string, number | string | boolean>> = [];
    results.push(await runManyPoolsScenario(redisContainer));
    await mkdir(OUT_DIR, { recursive: true });
    const outPath = join(OUT_DIR, "run-queue-gate-pools.json");
    await writeFile(outPath, JSON.stringify({ results }, null, 2));
    console.table(results);
    console.log(`wrote ${outPath}`);
  });
});
