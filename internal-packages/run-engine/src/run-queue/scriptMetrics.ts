import type { Redis } from "@internal/redis";
import type { Counter, Histogram, Meter } from "@internal/tracing";
import { ValueType } from "@internal/tracing";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The caller path that issued a script call. `ttl` is the TTL consumer's polling loop. `api`
 * covers direct RunQueue method calls (enqueue, ack, nack, dead-letter, ...), where the script
 * name already says what the operation was.
 */
export type ScriptPath = "sweep" | "job" | "worker_pop" | "concurrency_sweeper" | "ttl" | "api";

const SCRIPT_DURATION_BUCKETS_MS = [0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 1_000];

const DEQUEUE_WAIT_BUCKETS_MS = [
  10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
  1_800_000,
];

type ScriptFunction = (...args: unknown[]) => Promise<unknown>;

/**
 * Per-script call counts and client-side latency for every Lua script a RunQueue defines,
 * tagged with the caller path. Client-side duration includes Redis queueing and network time,
 * so it is latency, not server CPU.
 */
export class RunQueueScriptMetrics {
  readonly #enabled: boolean;
  readonly #path = new AsyncLocalStorage<ScriptPath>();
  readonly #calls: Counter;
  readonly #duration: Histogram;
  readonly #dequeueWait: Histogram;

  /**
   * With `enabled` false the class records nothing and adds no per-call work: scripts are not
   * wrapped and `withPath` calls `fn` directly.
   */
  constructor(meter: Meter, enabled: boolean) {
    this.#enabled = enabled;
    this.#calls = meter.createCounter("runqueue.script.calls", {
      description: "Lua script calls sent to the run queue Redis, by script and caller path",
      unit: "calls",
      valueType: ValueType.INT,
    });
    this.#duration = meter.createHistogram("runqueue.script.duration", {
      description:
        "Client-side latency of one run queue Lua script call (includes Redis queueing), by script and caller path",
      unit: "ms",
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: SCRIPT_DURATION_BUCKETS_MS },
    });
    this.#dequeueWait = meter.createHistogram("runqueue.dequeue.wait", {
      description:
        "Time from a run becoming eligible to its hand-off to a worker queue, by the path that moved it",
      unit: "ms",
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: DEQUEUE_WAIT_BUCKETS_MS },
    });
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Runs `fn` with every script it calls (across awaits) tagged with `path`. */
  withPath<T>(path: ScriptPath, fn: () => T): T {
    if (!this.#enabled) return fn();
    return this.#path.run(path, fn);
  }

  /** The caller path, or undefined when metrics are disabled. */
  get currentPath(): ScriptPath | undefined {
    if (!this.#enabled) return undefined;
    return this.#path.getStore() ?? "api";
  }

  /**
   * Wraps every script defined on `redis` so far. Call once, after all `defineCommand`s.
   *
   * ioredis pipelines copy these methods from the client and invoke them with `this` set to the
   * pipeline. Auto-pipelining does that synchronously from inside the client call, so a call made
   * while `inClientCall` is set was already counted at the client and passes straight through.
   * Any other pipeline call comes from an explicit `redis.pipeline()` or `multi()`: it is counted,
   * but has no duration sample, because the pipeline only resolves on `exec()`.
   */
  instrument(redis: Redis): void {
    if (!this.#enabled) return;

    const commands = redis as unknown as Record<string, ScriptFunction>;
    const calls = this.#calls;
    const duration = this.#duration;
    const currentPath = () => this.#path.getStore() ?? "api";
    let inClientCall = false;

    for (const script of Object.keys(redis.scriptsSet)) {
      const original = commands[script];
      if (typeof original !== "function") continue;

      commands[script] = function (this: unknown, ...args: unknown[]) {
        if (this !== redis) {
          if (!inClientCall) calls.add(1, { script, path: currentPath() });
          return original.apply(this, args);
        }

        const attributes = { script, path: currentPath() };
        calls.add(1, attributes);
        const startedAt = performance.now();
        let result: Promise<unknown>;
        inClientCall = true;
        try {
          result = original.apply(redis, args);
        } finally {
          inClientCall = false;
        }
        const record = () => duration.record(performance.now() - startedAt, attributes);
        result.then(record, record);
        return result;
      };
    }
  }

  /** Records eligible-to-hand-off wait for messages moved to worker queues on the current path. */
  recordDequeueWait(messages: Array<{ message: { eligibleAtMs?: number } }>): void {
    if (!this.#enabled || messages.length === 0) return;

    const attributes = { path: this.#path.getStore() ?? "api" };
    const now = Date.now();
    for (const { message } of messages) {
      if (typeof message.eligibleAtMs === "number") {
        this.#dequeueWait.record(Math.max(0, now - message.eligibleAtMs), attributes);
      }
    }
  }
}
