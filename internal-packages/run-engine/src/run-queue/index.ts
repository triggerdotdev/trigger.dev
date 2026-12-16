import {
  createRedisClient,
  type Callback,
  type Redis,
  type RedisOptions,
  type Result,
} from "@internal/redis";
import { createMetricsGaugeComputeLua } from "@internal/metrics-pipeline";
import type {
  Attributes,
  Counter,
  Histogram,
  Meter,
  ObservableResult,
  Span,
  SpanOptions,
  Tracer,
} from "@internal/tracing";
import {
  context,
  getMeter,
  propagation,
  SEMATTRS_MESSAGE_ID,
  SEMATTRS_MESSAGING_OPERATION,
  SEMATTRS_MESSAGING_SYSTEM,
  SpanKind,
  ValueType,
} from "@internal/tracing";
import { promiseWithResolvers, tryCatch } from "@trigger.dev/core";
import type { LogLevel } from "@trigger.dev/core/logger";
import { Logger } from "@trigger.dev/core/logger";
import { calculateNextRetryDelay, flattenAttributes } from "@trigger.dev/core/v3";
import { WORKER_QUEUE_VERSION } from "@trigger.dev/core/v3/workers";
import { type RetryOptions } from "@trigger.dev/core/v3/schemas";
import { Decimal } from "@trigger.dev/database";
import { CronSchema, Worker, type WorkerConcurrencyOptions } from "@trigger.dev/redis-worker";
import { nanoid } from "nanoid";
import type { Readable } from "node:stream";
import { setInterval, setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { MinimalAuthenticatedEnvironment } from "../shared/index.js";
import { attributesFromAuthenticatedEnv } from "../shared/index.js";
import type {
  InputPayload,
  OutputPayloadV2,
  RunQueueKeyProducer,
  RunQueueKeyProducerEnvironment,
  RunQueueSelectionStrategy,
  WorkerQueuePopOptions,
  WorkerQueueSelection,
} from "./types.js";
import { OutputPayload } from "./types.js";
import { weightedWorkerQueueOrder } from "./weightedWorkerQueueOrder.js";
import { WorkerQueueResolver } from "./workerQueueResolver.js";
import { RunQueueScriptMetrics } from "./scriptMetrics.js";

const SemanticAttributes = {
  QUEUE: "runqueue.queue",
  WORKER_QUEUE: "runqueue.workerQueue",
  WORKER_QUEUES: "runqueue.workerQueues",
  MASTER_QUEUE_SHARD: "runqueue.masterQueueShard",
  CONSUMER_ID: "runqueue.consumerId",
  RUN_ID: "runqueue.runId",
  RESULT_COUNT: "runqueue.resultCount",
  CONCURRENCY_KEY: "runqueue.concurrencyKey",
  ORG_ID: "runqueue.orgId",
};

/**
 * Gate helpers, spliced into scripts that admit or release runs. A gate is another
 * queue named in the message payload that the run must also hold a slot in while it
 * executes (payload shape: gates = [{queue, concurrencyKey?}]). Keys are built from
 * the payload's own org/proj/env, so gates always live in the message's hash slot.
 *
 * __gatesHaveCapacity / __gatesAcquire run on admit paths behind the gatesEnabled
 * flag. __gatesRelease runs on every release path UNCONDITIONALLY and is payload-
 * driven (a cheap substring probe before decoding), so slots acquired while the flag
 * was on always drain, and gateless messages pay near zero. Every holder joins the
 * gate's groupConcurrency set — keyed or keyless — so a totalConcurrency limit caps
 * across everything, matching the SDK's documented "total" semantics. __gateReconcile
 * is the same bounded self-heal as the total-cap gate. Group and gate sets are strict
 * mirrors of the member's home-queue currentConcurrency set (admits populate both
 * in one script), so a member whose message key is gone, or who is absent from its
 * home currentConcurrency set, holds no legitimate slot and is pruned. The home-set
 * rule is what heals leaks from release paths without the mirror (older builds
 * during a rolling upgrade), including runs parked in the DLQ or suspended on
 * checkpoints, which older rules based on the queue zset could never prune.
 */
/** TTL for gate queued counters: refreshed on every delta and on every read, so an
 * active or observed gate never re-anchors; the Lua helper inlines the same value. */
const GATE_QUEUED_COUNTER_TTL_SECONDS = 86400;
/** Idle blocking-pop connections kept per RunQueue when blockingPopPoolMaxIdle is unset. Pops are
 * not capped: one that finds no idle connection opens a new one, and a release past the limit
 * closes it. */
const DEFAULT_MAX_IDLE_BLOCKING_DEQUEUE_CLIENTS = 50;
/** Upper bound for blockingPopPoolMaxIdle; the webapp flag uses the same bound. */
const MAX_IDLE_BLOCKING_DEQUEUE_CLIENTS_LIMIT = 5000;
/** A pooled connection idle longer than this is closed, not reused: a link a NAT or load balancer
 * dropped silently still reports ready, and a BLPOP on it would hang until TCP gives up. */
const MAX_IDLE_BLOCKING_DEQUEUE_CLIENT_MS = 30_000;
/** How often idle blocking-pop connections are checked when no pop comes along to do it. */
const BLOCKING_POP_IDLE_REAP_INTERVAL_MS = 15_000;
/**
 * Puts a run whose BLPOP reply came after its pop's deadline back at the head of its worker queue,
 * once. The token makes a resend after a reconnect a no-op, and a run whose message is gone
 * (acked, cancelled or expired meanwhile) is not put back.
 * KEYS: worker queue, token, message. ARGV: message key, token TTL in seconds.
 * Returns 1 requeued, 0 already requeued by an earlier send, -1 message gone.
 */
const REQUEUE_LATE_BLOCKING_POP_LUA = `
if redis.call('EXISTS', KEYS[3]) == 0 then return -1 end
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', ARGV[2]) then return 0 end
redis.call('LPUSH', KEYS[1], ARGV[1])
return 1
`;
/** Outlives any ioredis resend of the requeue (20 retries, each up to a 10 s connect). */
const LATE_REQUEUE_TOKEN_TTL_SECONDS = 600;
/**
 * How long past its own timeout a blocking pop waits for Redis to answer. A connection whose link
 * died silently still reports ready, and Redis never sees the BLPOP, so its timeout never fires.
 */
const BLOCKING_POP_DEADLINE_MARGIN_MS = 5_000;
/** Node clamps a longer timer delay to 1 ms, which would cut a healthy pop at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Concurrency sets the sweeper processes at once from one SCAN page (the old COUNT 10 page width). */
export const SWEEPER_SET_CONCURRENCY = 10;
// A stranded-run suspect not seen again within a day is dropped.
const STRANDED_SUSPECT_RETENTION_MS = 24 * 60 * 60 * 1000;
// The last sweep's stranded-run candidate count is forgotten after a day without sweeps.
const STRANDED_SWEEP_CANDIDATES_TTL_SECONDS = 24 * 60 * 60;
/**
 * The stranded-run check scans the worker queue (LPOS), which blocks Redis for the length of the
 * list. Past this length it skips the scan and reports "unknown", which is never requeued: a long
 * backlog only delays reclaiming a stranded run until the list drains to this length.
 */
export const STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH = 10_000;

// Used when the master-queue options are unset. Changing these changes every deployment that does not set them.
export const MASTER_QUEUE_DEFAULTS = {
  cooloffPeriodMs: 10_000,
  cooloffCountThreshold: 10,
  consumerDequeueCount: 10,
} as const;

export const MASTER_QUEUE_CONSUMERS_INTERVAL = {
  /** Used when no interval is configured. */
  defaultMs: 500,
  /** Bounds for a runtime override, so a bad value can't stall or hammer the sweep. */
  minOverrideMs: 500,
  maxOverrideMs: 60_000,
} as const;

/** A runtime interval read: a number overrides the configured interval, undefined means no override. */
export type MasterQueueConsumersIntervalRead = () => number | undefined;

export type MasterQueueConsumersIntervalState = {
  /** The interval the last good read produced. Updated by each good read. */
  lastGoodMs?: number;
  /** The configured interval: used as given when there is no override, and before any good read. */
  fallbackMs?: number;
  onError?: (error: unknown) => void;
};

function clampOverrideIntervalMs(intervalMs: number): number {
  return Math.min(
    MASTER_QUEUE_CONSUMERS_INTERVAL.maxOverrideMs,
    Math.max(MASTER_QUEUE_CONSUMERS_INTERVAL.minOverrideMs, intervalMs)
  );
}

/**
 * The wait before the next master queue sweep. A static value is used as given. A function's number is
 * an override, clamped to the override bounds; undefined means no override, so the configured fallback
 * is used as given. A throw or a non-finite result keeps the last good interval, so a bad read can't
 * speed sweeps up; before any good read it uses the fallback, else the default.
 */
export function resolveMasterQueueConsumersIntervalMs(
  configured: number | MasterQueueConsumersIntervalRead | undefined,
  state: MasterQueueConsumersIntervalState = {}
): number {
  if (typeof configured !== "function") {
    return configured ?? MASTER_QUEUE_CONSUMERS_INTERVAL.defaultMs;
  }

  const configuredMs = state.fallbackMs ?? MASTER_QUEUE_CONSUMERS_INTERVAL.defaultMs;

  let intervalMs: number | undefined;
  try {
    intervalMs = configured();
  } catch (error) {
    state.onError?.(error);
    intervalMs = Number.NaN;
  }

  if (intervalMs === undefined) {
    state.lastGoodMs = configuredMs;
    return configuredMs;
  }

  if (!Number.isFinite(intervalMs)) {
    return state.lastGoodMs ?? configuredMs;
  }

  state.lastGoodMs = clampOverrideIntervalMs(intervalMs);
  return state.lastGoodMs;
}

/** Bounds for a runtime cooloff override, so a bad value can't stop or hammer the sweep. */
export const MASTER_QUEUE_COOLOFF_OVERRIDE_BOUNDS = {
  minCountThreshold: 1,
  maxCountThreshold: 100,
  minPeriodMs: 1_000,
  maxPeriodMs: 300_000,
} as const;

export type MasterQueueCooloffSettings = {
  countThreshold: number;
  periodMs: number;
};

/** A runtime cooloff read: a number overrides that setting, undefined means no override. */
export type MasterQueueCooloffRead = () =>
  | { countThreshold?: number; periodMs?: number }
  | undefined;

export type MasterQueueCooloffState = {
  /** Each setting's value from the last good read. */
  lastGoodCountThreshold?: number;
  lastGoodPeriodMs?: number;
  onError?: (error: unknown) => void;
};

function resolveCooloffSetting(
  override: number | undefined,
  configured: number,
  lastGood: number | undefined,
  min: number,
  max: number
): number {
  if (override === undefined) return configured;
  if (!Number.isFinite(override)) return lastGood ?? configured;
  return Math.min(max, Math.max(min, Math.floor(override)));
}

/**
 * The cooloff settings for one sweep. Without a read function, or when it returns undefined for a
 * setting, the configured value is used as given. An override is clamped to the override bounds. A
 * throw keeps the last good settings and a non-finite value keeps that setting's last good value, so
 * a bad read can't change the cooloff; before any good read the configured value is used.
 */
export function resolveMasterQueueCooloffSettings(
  configured: MasterQueueCooloffSettings,
  read: MasterQueueCooloffRead | undefined,
  state: MasterQueueCooloffState = {}
): MasterQueueCooloffSettings {
  if (!read) {
    return configured;
  }

  let overrides: ReturnType<MasterQueueCooloffRead>;
  try {
    overrides = read();
  } catch (error) {
    state.onError?.(error);
    return {
      countThreshold: state.lastGoodCountThreshold ?? configured.countThreshold,
      periodMs: state.lastGoodPeriodMs ?? configured.periodMs,
    };
  }

  const bounds = MASTER_QUEUE_COOLOFF_OVERRIDE_BOUNDS;
  state.lastGoodCountThreshold = resolveCooloffSetting(
    overrides?.countThreshold,
    configured.countThreshold,
    state.lastGoodCountThreshold,
    bounds.minCountThreshold,
    bounds.maxCountThreshold
  );
  state.lastGoodPeriodMs = resolveCooloffSetting(
    overrides?.periodMs,
    configured.periodMs,
    state.lastGoodPeriodMs,
    bounds.minPeriodMs,
    bounds.maxPeriodMs
  );

  return { countThreshold: state.lastGoodCountThreshold, periodMs: state.lastGoodPeriodMs };
}

/** What one master queue sweep of a shard did; also written to its span. */
type MasterQueueShardSweepResult = {
  /** Queues the sweep called a dequeue script for. */
  attemptedQueues: number;
  /** Queues skipped because they were in cooloff. */
  cooloffSkippedQueues: number;
  /** Queues this sweep put into cooloff. */
  cooloffParkedQueues: number;
  messagesDequeued: number;
};

/** Counters a dequeue script tallies for its reconcile work; positional on the reply's third slot. */
type ReconcileCounters = {
  passesGroup: number;
  passesGate: number;
  cooldown: number;
  budgetExhausted: number;
  scanned: number;
  prunedGone: number;
  prunedOrphan: number;
  unblocked: number;
  disabled: number;
};

/**
 * Integer option clamped to [min, max]; anything non-finite falls back. The ceiling is an
 * operational bound first (a scan page is walked inside one atomic script on the Redis
 * main thread, so its size caps the stall one misconfigured pass can cause) and a format
 * guard second: Lua's `tostring` renders anything at or above 1e15 in exponent form, which
 * Redis rejects as an EX or COUNT argument and would fail every saturated dequeue.
 */
function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** How long a run whose worker queue push was refused waits before the next attempt. */
const WORKER_QUEUE_PUSH_RETRY_DELAY_MS = 1000;
/** Key (+ CK variant name) holding a variant's retry deadline after a refused push. */
const CK_PUSH_RETRY_KEY_PREFIX = "workerQueuePushRetryAt:";

/**
 * Pushes a run onto its worker queue from inside a dequeue script, so taking the concurrency
 * slot and the push commit together. A push made afterwards in a separate call can fail (OOM, a
 * dropped connection, a crash) and leave the run holding a slot on no queue.
 *
 * Call __pushToWorkerQueue before taking the slot and take it only if that returns true. Redis
 * does not undo a script's earlier writes when a later command fails, so a failed push must leave
 * the run untouched in its queue for the next dequeue.
 *
 * The writes after a successful push must not raise: Redis would keep the push and abort the
 * admission, leaving the run both queued and pushed.
 *
 * Under OOM, Redis refuses writes only until the script's first write succeeds. In a clean script
 * the push is that first write, so it is refused, nothing is taken and the run is not re-scored;
 * the script then errors at its closing master queue update, so the caller sees a failed dequeue,
 * not a push failure in the reply. Push failures in the reply cover refusals that do not abort the script, such as a worker
 * queue key of the wrong type.
 *
 * Mirrors WorkerQueueResolver.getWorkerQueueFromMessage. A script splices three parts:
 * workerQueuePushStateLua near the top, WORKER_QUEUE_PUSH_FAILURES_REPLY_LUA in its reply, and
 * workerQueuePushHelpersLua after its exits that admit nothing and before its admit loop. Most
 * dequeue calls admit nothing (a queue at its limit, nothing due), and building the helpers there
 * is wasted work. The script must define `keyPrefix` and `messageKeyPrefix`, and pass the overrides
 * JSON ('' for none) and the unprefixed worker queue key prefix as the given ARGV slots.
 */
function workerQueuePushStateLua() {
  return `
-- Refused pushes, returned to the caller in the reply: a refused push leaves the run in its
-- queue, so without this a stuck queue would look like one with no capacity.
local __wqPushFailures = 0
local __wqPushError = false
`;
}

/** The reply slot for refused pushes: false, or { count, first error }. */
const WORKER_QUEUE_PUSH_FAILURES_REPLY_LUA =
  "__wqPushFailures > 0 and { __wqPushFailures, __wqPushError } or false";

/** The push helpers. See workerQueuePushStateLua for where they go. */
function workerQueuePushHelpersLua(overridesArg: number, workerQueueKeyPrefixArg: number) {
  return `
local __wqKeyPrefix = keyPrefix .. (ARGV[${workerQueueKeyPrefixArg}] or '')
-- Worker queues that refused a push in this call. Later runs for them are deferred without a
-- push, so a run cannot be pushed ahead of an earlier one that was refused.
local __wqRefused = {}
-- Spaces deferred runs 1ms apart, so they keep their order instead of tying on one score.
local __wqDeferSeq = 0
-- Decoded on first use, so a call that admits no v2 run does not pay for it.
local __wqOverridesDecoded = false
local __wqOverridesTable = nil
local function __wqOverrides()
  if not __wqOverridesDecoded then
    __wqOverridesDecoded = true
    local raw = ARGV[${overridesArg}]
    if raw and raw ~= '' then
      local ok, decoded = pcall(cjson.decode, raw)
      if ok and type(decoded) == 'table' then __wqOverridesTable = decoded end
    end
  end
  return __wqOverridesTable
end

local function __wqPick(map, key)
  if type(map) ~= 'table' or type(key) ~= 'string' then return nil end
  local value = map[key]
  if type(value) == 'string' and value ~= '' then return value end
  return nil
end

local function __wqIsVersioned(name)
  return type(name) == 'string' and string.match(name, '^[^:]*:([^:]*)') == '${WORKER_QUEUE_VERSION}'
end

local function __wqResolve(m)
  if m.version == '2' then
    local overrides = __wqOverrides()
    if overrides and not __wqIsVersioned(m.workerQueue) then
      local override = __wqPick(overrides.environmentId, m.environmentId)
        or __wqPick(overrides.projectId, m.projectId)
        or __wqPick(overrides.orgId, m.orgId)
        or __wqPick(overrides.workerQueue, m.workerQueue)
      if override then return override end
    end
    return m.workerQueue
  end
  if m.environmentType == 'DEVELOPMENT' then return m.environmentId end
  if type(m.masterQueues) == 'table' then return m.masterQueues[1] end
  return nil
end

local function __pushToWorkerQueue(messageData, messageId)
  local workerQueue = type(messageData) == 'table' and __wqResolve(messageData) or nil
  -- Same key the Node side produces for a missing value: workerQueueKey('').
  if type(workerQueue) ~= 'string' then workerQueue = '' end
  if __wqRefused[workerQueue] then return false end
  local pushed = redis.pcall('RPUSH', __wqKeyPrefix .. workerQueue, string.sub(messageKeyPrefix, #keyPrefix + 1) .. messageId)
  if type(pushed) == 'number' then return true end
  __wqRefused[workerQueue] = true
  __wqPushFailures = __wqPushFailures + 1
  if not __wqPushError then
    __wqPushError = type(pushed) == 'table' and tostring(pushed.err) or tostring(pushed)
  end
  return false
end

-- A refused run goes behind the runs due now, the way a nack re-scores a run, so a destination
-- that keeps refusing cannot pin the read window and starve runs for healthy destinations.
-- The run loses its original score (FIFO position and priority offset) in exchange. Runs
-- deferred in the same call keep their order relative to each other.
local function __deferRefusedRun(queueKey, envQueueKey, messageId, currentTime)
  __wqDeferSeq = __wqDeferSeq + 1
  local retryAt = currentTime + ${WORKER_QUEUE_PUSH_RETRY_DELAY_MS} + __wqDeferSeq
  redis.pcall('ZADD', queueKey, 'XX', retryAt, messageId)
  redis.pcall('ZADD', envQueueKey, 'XX', retryAt, messageId)
  return retryAt
end
`;
}

/**
 * The gate helpers in four parts. Every script but the two dequeue scripts splices them whole,
 * via queueGatesLuaHelpers. The dequeue scripts splice parking and reconcile near the top, and
 * gateKeys and admit (used only by their admit loops) after their exits that admit nothing, so
 * a dequeue that admits nothing does not build them. Nothing in parking or reconcile may call a
 * helper in gateKeys or admit; assertGatePartsOrder checks this when the module loads.
 */
function queueGatesLuaHelperParts(park: boolean) {
  const ifPark = (lua: string) => (park ? lua : "");
  const parking = ifPark(`
-- Gate parking. A sub-queue whose head is blocked at a full gate pool is parked in its ckIndex
-- and waits in the pool's waiters zset (__waitersKey), scored by its head run. The member is <master queue key>|<queue>:ck:<key>
-- without the key prefix, and without the org/proj/env part, which is the pool's own. A slot
-- freed in the pool moves the oldest count back to their head score in the ckIndex and the
-- master queue, so the next dequeue reads them; admission is still the dequeue's decision.
-- A waiter whose sub-queue is gone, or is already due, is dropped and nothing is written.
-- __parkPool and __parkTtl are the pool and head TTL of the block the current candidate
-- met; __parkRoom is a pool its hint named that turned out to have room.
local __parkPool, __parkTtl, __parkRoom = nil, nil, nil
-- CK wildcard queues (without the key prefix) this script's wakes made due. A release script
-- returns them so the caller can schedule their processing, as an ack does for its own queue.
local __woken = {}
local function __wokenList()
  local out = {}
  for name in pairs(__woken) do out[#out + 1] = name end
  return out
end
-- A pool's waiters: <base>:ckWaiters:<key>, <base>:waiters or <base>:groupWaiters. Like ckHint,
-- names no queue-derived key can take, whatever a concurrency key contains.
local function __waitersKey(setKey)
  local group = ':groupConcurrency'
  if string.sub(setKey, -#group) == group then
    return string.sub(setKey, 1, -#group - 1) .. ':groupWaiters'
  end
  local variant = string.sub(setKey, 1, -#':currentConcurrency' - 1)
  local p = string.find(variant, ':ck:', 1, true)
  if p then return string.sub(variant, 1, p - 1) .. ':ckWaiters:' .. string.sub(variant, p + 4) end
  return variant .. ':waiters'
end
-- A pool's busy marker, named the same way: <base>:ckParkBusy:<key>, <base>:parkBusy or
-- <base>:groupParkBusy. Set by parks at or above the park rate; wakes never remove it.
local function __parkBusyKey(setKey)
  local group = ':groupConcurrency'
  if string.sub(setKey, -#group) == group then
    return string.sub(setKey, 1, -#group - 1) .. ':groupParkBusy'
  end
  local variant = string.sub(setKey, 1, -#':currentConcurrency' - 1)
  local p = string.find(variant, ':ck:', 1, true)
  if p then return string.sub(variant, 1, p - 1) .. ':ckParkBusy:' .. string.sub(variant, p + 4) end
  return variant .. ':parkBusy'
end
-- An environment's parked marker: <env>:gateParked, set by every park for twice the longest park
-- (never shortened), so it outlives every waiters zset in the environment. A wake in an
-- environment without it has no waiter to pop and returns at once. Read once per pool's
-- environment a call; a park in the same call marks it set.
local __envParked = {}
local function __envParkedKey(setKey)
  local q = string.find(setKey, ':queue:', 1, true)
  if not q then return nil end
  return string.sub(setKey, 1, q - 1) .. ':gateParked'
end
-- Pops until count waiters are woken, dropping dead entries (a sub-queue gone or already due)
-- on the way. It pops no more once 20 have been dropped; a pop takes up to count entries, so a
-- reconcile wake for many pruned slots can drop more than 20 in its one pop.
local function __poolWake(setKey, keyPrefix, count)
  local q = string.find(setKey, ':queue:', #keyPrefix + 1, true)
  if not q then return end
  local parkedKey = __envParkedKey(setKey)
  local parked = __envParked[parkedKey]
  if parked == nil then
    parked = redis.call('EXISTS', parkedKey) == 1
    __envParked[parkedKey] = parked
  end
  if not parked then return end
  local envPart = string.sub(setKey, #keyPrefix + 1, q + 6)
  local waitersKey = __waitersKey(setKey)
  local woken, dropped = 0, 0
  while woken < count and dropped < 20 do
    local popped = redis.call('ZPOPMIN', waitersKey, count - woken)
    if #popped == 0 then return end
    for i = 1, #popped, 2 do
      local member, score = popped[i], tonumber(popped[i + 1])
      local bar = string.find(member, '|', 1, true)
      local ck = bar and string.find(member, ':ck:', bar + 1, true)
      local current = nil
      local queueName, ckIndexKey, subQueue
      if ck then
        queueName = envPart .. string.sub(member, bar + 1, ck - 1)
        ckIndexKey = keyPrefix .. queueName .. ':ckIndex'
        subQueue = envPart .. string.sub(member, bar + 1)
        current = redis.call('ZSCORE', ckIndexKey, subQueue)
      end
      -- Still parked with the same head: the key's oldest run has the score it parked with.
      -- A key whose head was removed or replaced is not waiting on this pool any more.
      local head = current and tonumber(current) > score
        and redis.call('ZRANGE', keyPrefix .. subQueue, 0, 0, 'WITHSCORES')
      if head and head[2] and tonumber(head[2]) == score then
        woken = woken + 1
        redis.call('ZADD', ckIndexKey, score, subQueue)
        local masterQueueKey = keyPrefix .. string.sub(member, 1, bar - 1)
        local wildcard = queueName .. ':ck:*'
        local masterScore = redis.call('ZSCORE', masterQueueKey, wildcard)
        if not masterScore or tonumber(masterScore) > score then
          redis.call('ZADD', masterQueueKey, score, wildcard)
        end
        __woken[wildcard] = true
      else
        dropped = dropped + 1
      end
    end
  end
end
`);
  const gateKeys = `
local function __gateKeys(gatesKeyPrefix, msg, gate)
  local base = gatesKeyPrefix .. '{org:' .. msg.orgId .. '}:proj:' .. msg.projectId .. ':env:' .. msg.environmentId .. ':queue:' .. gate.queue
  local gateKey = gate.concurrencyKey
  if (not gateKey or gateKey == '') and msg.concurrencyKey and msg.concurrencyKey ~= '' then
    gateKey = msg.concurrencyKey
  end
  local variant = base
  if gateKey and gateKey ~= '' then
    variant = base .. ':ck:' .. gateKey
  end
  return base, variant, gateKey
end`;
  const reconcile = `-- Reconcile bounds and counters for one script execution. The dequeue scripts build
-- this from ARGV before the helper splice and thread it through the admit checks;
-- enqueue fast paths pass nil and never reconcile. Every pass and prune is tallied
-- here and rides back on the reply's third slot, so the caller can meter reconcile
-- work without a single extra Redis command.
-- scanBudget, when given, also bounds the call by members scanned: passes over small sets
-- are cheap and passes over large ones are not, so the two are counted separately. The
-- first freePasses passes are not subject to it, because a scan page is not capped at
-- scanCount: a set of up to 128 members comes back whole, and larger ones a little over.
local function __reconcileNew(enabled, scanCount, lockTtl, maxPasses, scanBudget, freePasses)
  return {
    enabled = enabled,
    scanCount = scanCount,
    lockTtl = lockTtl,
    remaining = maxPasses,
    scanLeft = scanBudget,
    freePasses = freePasses or 0,
    passesGroup = 0,
    passesGate = 0,
    cooldown = 0,
    budgetExhausted = 0,
    scanned = 0,
    prunedGone = 0,
    prunedOrphan = 0,
    unblocked = 0,
    disabled = 0,
  }
end

-- Flat counter array for the reply, or false when no reconcile was attempted so the
-- common path stays a nil slot. Positional: the TS parser reads the same order.
local function __reconcileReply(rc)
  if not rc then return false end
  if rc.passesGroup + rc.passesGate + rc.cooldown + rc.budgetExhausted + rc.disabled == 0 then return false end
  return { rc.passesGroup, rc.passesGate, rc.cooldown, rc.budgetExhausted, rc.scanned, rc.prunedGone, rc.prunedOrphan, rc.unblocked, rc.disabled }
end

-- One bounded self-heal pass over a saturated set: a single SSCAN page behind a
-- per-set lock. A member is pruned when its message key is gone (rule 1) or when it
-- is absent from its home currentConcurrency set (rule 2), since admits populate
-- home and mirrors in one script and a legitimate holder is always in home. The limit
-- argument lets the pass record whether pruning actually re-opened the set.
local function __gateReconcile(setKey, msgKeyPrefix, reconcileKeyPrefix, rc, kind, limit)
  if not msgKeyPrefix then return end
  rc = rc or __reconcileNew(true, 100, 10, 1000000)
  if not rc.enabled then
    rc.disabled = rc.disabled + 1
    return
  end
  if rc.remaining <= 0 or (rc.scanLeft and rc.scanLeft <= 0 and rc.passesGroup + rc.passesGate >= rc.freePasses) then
    rc.budgetExhausted = rc.budgetExhausted + 1
    return
  end
  -- The lock is a per-set cooldown, not a mutex: scripts are already atomic, so a held
  -- lock means another pass ran within lockTtl and this one is deliberately skipped.
  if not redis.call('SET', setKey .. ':reconcileLock', '1', 'NX', 'EX', tostring(rc.lockTtl)) then
    rc.cooldown = rc.cooldown + 1
    return
  end
  rc.remaining = rc.remaining - 1
  if kind == 'group' then
    rc.passesGroup = rc.passesGroup + 1
  else
    rc.passesGate = rc.passesGate + 1
  end
  local cursorKey = setKey .. ':reconcileCursor'
  local cursor = redis.call('GET', cursorKey) or '0'
  local scanResult = redis.call('SSCAN', setKey, cursor, 'COUNT', tostring(rc.scanCount))
  redis.call('SET', cursorKey, scanResult[1], 'EX', '3600')
  if rc.scanLeft then rc.scanLeft = rc.scanLeft - math.max(#scanResult[2], 1) end
  local pruned = 0
  for _, memberId in ipairs(scanResult[2]) do
    rc.scanned = rc.scanned + 1
    local rawMemberPayload = redis.call('GET', msgKeyPrefix .. memberId)
    if not rawMemberPayload then
      redis.call('SREM', setKey, memberId)
      rc.prunedGone = rc.prunedGone + 1
      pruned = pruned + 1
    elseif reconcileKeyPrefix then
      local okMember, member = pcall(cjson.decode, rawMemberPayload)
      if okMember and type(member) == 'table' and type(member.queue) == 'string' then
        local homeConcurrencyKey = reconcileKeyPrefix .. member.queue .. ':currentConcurrency'
        if homeConcurrencyKey ~= setKey and redis.call('SISMEMBER', homeConcurrencyKey, memberId) == 0 then
          redis.call('SREM', setKey, memberId)
          rc.prunedOrphan = rc.prunedOrphan + 1
          pruned = pruned + 1
        end
      end
    end
  end
  if pruned > 0 and limit and tonumber(redis.call('SCARD', setKey) or '0') < limit then
    rc.unblocked = rc.unblocked + 1
  end${ifPark(`
  if pruned > 0 and reconcileKeyPrefix then __poolWake(setKey, reconcileKeyPrefix, pruned + 2) end`)}
end`;
  const admit = `-- Per-key override key for a concurrency-key variant: <base>:ckLimit:<key>. Queue names
-- never contain ':', so the first ':ck:' is the variant delimiter, and the result cannot
-- coincide with any run's queue or queue-derived key whatever the key value contains.
local function __ckLimitKeyFromVariant(variant)
  local p = string.find(variant, ':ck:', 1, true)
  if not p then return nil end
  return string.sub(variant, 1, p - 1) .. ':ckLimit:' .. string.sub(variant, p + 4)
end

-- The per-key limit in force for one pool: the pool's perKey, replaced by the key's override
-- when overrides are enabled and the pool declares a perKey above zero. An absent perKey
-- (removed by a deploy) takes its overrides out of force; a paused pool (perKey 0) stays paused.
local function __perKeyLimitRaw(enabled, baseRaw, ckLimitKey)
  if enabled and baseRaw and tonumber(baseRaw) > 0 and ckLimitKey then
    local override = redis.call('GET', ckLimitKey)
    if override then return override end
  end
  return baseRaw or '1000000'
end

local function __gatesHaveCapacity(gatesKeyPrefix, msg, messageId, envLimit, msgKeyPrefix, rc, keyLimitsEnabled)
  if not msg.gates then return true end
  for _, gate in ipairs(msg.gates) do
    local base, variant, gateKey = __gateKeys(gatesKeyPrefix, msg, gate)
    local occupancy = tonumber(redis.call('SCARD', variant .. ':currentConcurrency') or '0')
    -- A per-key override on the gate applies to the pool that follows the run's own key; a
    -- gate pinned to a literal key is a shared pool the override API addresses by that
    -- literal key, so it reads the same way.
    local ckLimitKey = nil
    if gateKey and gateKey ~= '' then ckLimitKey = base .. ':ckLimit:' .. gateKey end
    local perKeyRaw = __perKeyLimitRaw(keyLimitsEnabled, redis.call('GET', base .. ':concurrency'), ckLimitKey)
    local perKeyLimit = math.min(tonumber(perKeyRaw), envLimit)
    if occupancy >= perKeyLimit and redis.call('SISMEMBER', variant .. ':currentConcurrency', messageId) == 0 then
      __gateReconcile(variant .. ':currentConcurrency', msgKeyPrefix, gatesKeyPrefix, rc, 'gate', perKeyLimit)
      return false, 'k', base, gateKey or ''
    end
    local rawTotal = redis.call('GET', base .. ':totalConcurrency')
    if rawTotal then
      local totalLimit = math.min(tonumber(rawTotal), envLimit)
      local groupKey = base .. ':groupConcurrency'
      if tonumber(redis.call('SCARD', groupKey) or '0') >= totalLimit and redis.call('SISMEMBER', groupKey, messageId) == 0 then
        __gateReconcile(groupKey, msgKeyPrefix, gatesKeyPrefix, rc, 'group', totalLimit)
        return false, 't', base, ''
      end
    end
  end
  return true
end

-- Skip-ahead hints. When a sub-queue's head run is blocked at a full gate pool, the pool and
-- the head are remembered under <base>:ckHint:<key> (a name no queue-derived key can take,
-- like ckLimit). The next dequeue that reads the sub-queue checks that pool first: same
-- head and still full means still blocked, without fetching or decoding the payload. A
-- hint only ever saves work. Anything else (new head, room in the pool, a missing or
-- malformed hint) drops it and takes the normal path, which decides admission as before.
local function __ckHintKey(variant)
  local p = string.find(variant, ':ck:', 1, true)
  if not p then return nil end
  return string.sub(variant, 1, p - 1) .. ':ckHint:' .. string.sub(variant, p + 4)
end

-- A hint lives ten minutes and is not refreshed: long enough that a sub-queue deep in a
-- large backlog is still hinted when it is next read, short enough that hints for finished
-- runs do not linger, and no extra command per skip.
local function __hintWrite(variant, messageId, kind, base, gateKey, ttlExpiresAt)
  local hintKey = __ckHintKey(variant)
  if hintKey and kind then
    redis.call('SET', hintKey, cjson.encode({ messageId, kind, base, gateKey, ttlExpiresAt or 0 }), 'EX', '600')
  end
end

local function __hintSetKey(kind, base, gateKey)
  if kind == 't' then return base .. ':groupConcurrency' end
  if gateKey ~= '' then return base .. ':ck:' .. gateKey .. ':currentConcurrency' end
  return base .. ':currentConcurrency'
end

-- Records a block the normal path found: the hint, and the pool as full for the rest of the
-- call, so later sub-queues waiting on it are passed over without their payloads being
-- read. A pool this check's reconcile just pruned is left to be looked at again.
local function __hintBlock(memo, pruned, variant, messageId, kind, base, gateKey, ttlExpiresAt)
  __hintWrite(variant, messageId, kind, base, gateKey, ttlExpiresAt)
  if kind and not pruned then memo[__hintSetKey(kind, base, gateKey)] = true end${ifPark(`
  if kind and not pruned then __parkPool, __parkTtl = __hintSetKey(kind, base, gateKey), ttlExpiresAt end`)}
end

-- Whether the pool a hint names is full for this message, by the rule __gatesHaveCapacity
-- applies to it. memo holds each pool's answer for the rest of the call; a pool first seen
-- full gets the bounded reconcile a blocked sub-queue triggers on the normal path.
local function __hintPoolFull(memo, kind, base, gateKey, messageId, envLimit, keyLimitsEnabled, msgKeyPrefix, gatesKeyPrefix, rc)
  local setKey = __hintSetKey(kind, base, gateKey)
  -- A run already counted in the pool is the normal path's to admit, as it always has.
  if redis.call('SISMEMBER', setKey, messageId) == 1 then return false end
  if memo[setKey] == nil then
    local limit = nil
    if kind == 't' then
      local rawTotal = redis.call('GET', base .. ':totalConcurrency')
      if rawTotal then limit = math.min(tonumber(rawTotal), envLimit) end
    else
      local ckLimitKey = nil
      if gateKey ~= '' then ckLimitKey = base .. ':ckLimit:' .. gateKey end
      limit = math.min(tonumber(__perKeyLimitRaw(keyLimitsEnabled, redis.call('GET', base .. ':concurrency'), ckLimitKey)), envLimit)
    end
    local full = false
    if limit and tonumber(redis.call('SCARD', setKey) or '0') >= limit then
      __gateReconcile(setKey, msgKeyPrefix, gatesKeyPrefix, rc, kind == 't' and 'group' or 'gate', limit)
      full = tonumber(redis.call('SCARD', setKey) or '0') >= limit
    end
    memo[setKey] = full
  end${ifPark(`
  if not memo[setKey] then __parkRoom = setKey end`)}
  return memo[setKey]
end

-- A head whose run has expired, or whose message is gone, is never passed over: the normal
-- path is what expires or removes it, so the runs behind it are not held up.
local function __hintBlocked(memo, variant, messageId, now, envLimit, keyLimitsEnabled, msgKeyPrefix, gatesKeyPrefix, rc)
  local hintKey = __ckHintKey(variant)
  if not hintKey then return false end
  local raw = redis.call('GET', hintKey)
  if not raw then return false end
  local ok, d = pcall(cjson.decode, raw)
  if ok and type(d) == 'table' and d[1] == messageId and (d[2] == 'k' or d[2] == 't')
    and type(d[3]) == 'string' and type(d[4]) == 'string'
    and type(d[5]) == 'number' and (d[5] == 0 or d[5] > now)
    and redis.call('EXISTS', msgKeyPrefix .. messageId) == 1
    and __hintPoolFull(memo, d[2], d[3], d[4], messageId, envLimit, keyLimitsEnabled, msgKeyPrefix, gatesKeyPrefix, rc) then${ifPark(`
    __parkPool, __parkTtl = __hintSetKey(d[2], d[3], d[4]), d[5]`)}
    return true
  end
  redis.call('DEL', hintKey)
  return false
end

local function __gatesAcquire(gatesKeyPrefix, msg, messageId)
  if not msg.gates then return end
  for _, gate in ipairs(msg.gates) do
    local base, variant = __gateKeys(gatesKeyPrefix, msg, gate)
    redis.call('SADD', variant .. ':currentConcurrency', messageId)
    redis.call('SADD', base .. ':groupConcurrency', messageId)
  end
end

local function __gatesRelease(gatesKeyPrefix, rawPayload, messageId)
  if not rawPayload or rawPayload == false then return end
  if not string.find(rawPayload, '"gates"', 1, true) then return end
  local ok, msg = pcall(cjson.decode, rawPayload)
  if not ok or type(msg) ~= 'table' or not msg.gates then return end
  for _, gate in ipairs(msg.gates) do
    local base, variant = __gateKeys(gatesKeyPrefix, msg, gate)
    local removed = redis.call('SREM', variant .. ':currentConcurrency', messageId)
    if removed == 1 then${
      park
        ? `
      __poolWake(variant .. ':currentConcurrency', gatesKeyPrefix, 3)
      if redis.call('SREM', base .. ':groupConcurrency', messageId) == 1 then
        __poolWake(base .. ':groupConcurrency', gatesKeyPrefix, 3)
      end`
        : `
      redis.call('SREM', base .. ':groupConcurrency', messageId)`
    }
    end
  end
end

-- Per-gate queued counter: runs that are queued and must clear the gate to execute.
-- Callers gate the delta on the actual queue-zset transition (ZADD added == 1 /
-- ZREM removed == 1) so re-enqueues and already-removed members never double count;
-- gates sharing a base (duplicate entries, key variants) count once per run. The
-- 24h TTL refreshes on every delta, so an ACTIVE gate's count never resets while
-- drift from delta-less paths (a mixed-version rollout, a stale-entry cleanup)
-- clears once the gate has been quiet for a day. The residual gap is a gate idle
-- for 24h with runs still queued (e.g. paused with no new enqueues): its counter
-- expires and under-counts until the backlog fully drains. Payload-driven and
-- flag-independent, like release, so counts stay exact across flag flips.
local function __gateQueuedDelta(gatesKeyPrefix, msg, delta)
  if type(msg) ~= 'table' or not msg.gates then return end
  local seenBases = {}
  for _, gate in ipairs(msg.gates) do
    local base = __gateKeys(gatesKeyPrefix, msg, gate)
    if not seenBases[base] then
      seenBases[base] = true
      local counterKey = base .. ':gateQueuedCounter'
      if delta > 0 then
        redis.call('INCRBY', counterKey, delta)
        redis.call('EXPIRE', counterKey, '86400')
      elseif tonumber(redis.call('GET', counterKey) or '0') > 0 then
        redis.call('DECRBY', counterKey, -delta)
        redis.call('EXPIRE', counterKey, '86400')
      end
    end
  end
end

local function __gateQueuedDeltaRaw(gatesKeyPrefix, rawPayload, delta)
  if not rawPayload or rawPayload == false then return end
  if not string.find(rawPayload, '"gates"', 1, true) then return end
  local ok, msg = pcall(cjson.decode, rawPayload)
  if not ok then return end
  __gateQueuedDelta(gatesKeyPrefix, msg, delta)
end`;
  return { parking, gateKeys, reconcile, admit };
}

/**
 * The gate helpers, with or without gate parking (see RunQueueOptions.gateSkipAhead.park).
 * Without it the text is the one every script has always spliced, so a queue with parking off
 * runs the same scripts as before. With it, a run parked at a full pool waits in
 * <pool>:waiters, and a slot freed in that pool wakes the oldest few (see __poolWake).
 */
function queueGatesLuaHelpers(park: boolean): string {
  const { parking, gateKeys, reconcile, admit } = queueGatesLuaHelperParts(park);
  return `${parking}${gateKeys}\n\n${reconcile}\n\n${admit}`;
}

const QUEUE_GATES_LUA_HELPERS = queueGatesLuaHelpers(false);
const QUEUE_GATES_PARK_LUA_HELPERS = queueGatesLuaHelpers(true);
const QUEUE_GATES_LUA_PARTS = queueGatesLuaHelperParts(false);
const QUEUE_GATES_PARK_LUA_PARTS = queueGatesLuaHelperParts(true);

/**
 * Throws if parking or reconcile calls a function defined in gateKeys or admit. The dequeue
 * scripts define those after their exits, so such a call would fail in Redis, and only on the
 * path that makes it.
 */
function assertGatePartsOrder(parts: ReturnType<typeof queueGatesLuaHelperParts>) {
  const late = [...`${parts.gateKeys}\n${parts.admit}`.matchAll(/^local function (\w+)/gm)].map(
    (match) => match[1]
  );
  const early = `${parts.parking}\n${parts.reconcile}`
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
  const misplaced = late.filter((name) => new RegExp(`\\b${name}\\b`).test(early));
  if (misplaced.length > 0) {
    throw new Error(
      `Gate helpers used before the dequeue scripts define them: ${misplaced.join(", ")}`
    );
  }
}
assertGatePartsOrder(QUEUE_GATES_LUA_PARTS);
assertGatePartsOrder(QUEUE_GATES_PARK_LUA_PARTS);

/**
 * Whether setting a limit to `next` raises it from the stored `previous` value. No stored value
 * means no limit, so nothing set over it is a raise.
 */
function isLimitRaise(previous: string | null, next: number): boolean {
  if (previous === null) return false;
  const previousLimit = Number(previous);
  return !Number.isFinite(previousLimit) || next > previousLimit;
}

/** How far the CK dequeue scripts push a sub-queue they refused at its limit (`currentTime + 1000`). */
const CK_SUBQUEUE_RETRY_MS = 1000;

/** Suffix of the gate-parking variant of a script, e.g. acknowledgeMessageGatePark. */
const GATE_PARK_SUFFIX = "GatePark";
/** The park-length buckets of the parking dequeue's reply, in its order (see __parkStats). */
const GATE_PARK_LENGTH_BUCKETS = ["le_1s", "le_5s", "le_15s", "le_30s", "gt_30s"] as const;
/** Bucket bounds for runqueue.gate.park.backlog; the park rate defaults to 50. */
const GATE_PARK_BACKLOG_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
/** The scripts gate parking changes: every one that releases a gate slot, reconciles or parks. */
const GATE_PARK_COMMANDS = [
  "enqueueMessage",
  "enqueueMessageWithTtl",
  "enqueueMessageCkTracked",
  "enqueueMessageWithTtlCkTracked",
  "expireTtlRunsTracked",
  "dequeueMessagesFromQueue",
  "dequeueMessagesFromCkQueueTracked",
  "acknowledgeMessage",
  "acknowledgeMessageCkTracked",
  "nackMessage",
  "nackMessageCkTracked",
  "moveToDeadLetterQueue",
  "moveToDeadLetterQueueCkTracked",
  "releaseConcurrency",
  "releaseConcurrencyTracked",
  "clearMessageFromConcurrencySets",
  "clearMessageFromConcurrencySetsTracked",
] as const;
type GateParkCommand = (typeof GATE_PARK_COMMANDS)[number];
/** Release scripts whose parking copy returns the queues its wakes made due (see __woken). */
const GATE_PARK_RELEASE_COMMANDS: ReadonlySet<GateParkCommand> = new Set([
  "acknowledgeMessage",
  "acknowledgeMessageCkTracked",
  "nackMessage",
  "nackMessageCkTracked",
  "moveToDeadLetterQueue",
  "moveToDeadLetterQueueCkTracked",
  "releaseConcurrency",
  "releaseConcurrencyTracked",
  "clearMessageFromConcurrencySets",
  "clearMessageFromConcurrencySetsTracked",
]);

// Prelude spliced at the top of every gauge-carrying script: declares the gauge slot and
// the return wrapper. A splice fills __qm_g; every return goes through __qmret so the reply
// is always {original, gauge}. A nil original becomes false, else Lua drops it from the
// multi-bulk reply (which would swallow the gauge on the dequeue throttle paths).
const QUEUE_METRICS_GAUGE_PRELUDE = `
local __qm_g = false
local function __qmret(r) if r == nil then r = false end return {r, __qm_g} end`;

/** Total-concurrency tail (gauge[10]/gauge[11]): live group cardinality + raw stored cap.
 * Requires the groupConcurrencyKey local and the __totalLimitRaw memo (one GET shared with
 * the total-cap gate); every script that runs a gauge with this tail declares both. The
 * group SCARD stays a fresh read: it must be post-admission. */
const QUEUE_METRICS_TOTAL_GAUGE_EXTRAS = {
  totalRunning: "redis.call('SCARD', groupConcurrencyKey)",
  totalLimit: "__totalLimitRaw() or '0'",
};

/** The gauge layout is positional (totals ride behind the CK slots), so the plain
 * scripts zero-fill the CK health fields: a base queue has no CK variants to backlog. */
const QUEUE_METRICS_PLAIN_CK_ZERO_EXTRAS = {
  ckBacklogged: "0",
  ckMaxWaitMs: "0",
};

// Fresh-read gauge for splice points with no reusable locals: enqueue slow-path (before
// return 0) and the base dequeue's sample-at-return wrapper. Gated on the last ARGV so it
// is inert unless the caller opts in. CK queues emit per-subqueue depth (queue_name
// aggregates via the MV).
const QUEUE_METRICS_GAUGE_LUA = createMetricsGaugeComputeLua({
  enabledArg: "ARGV[#ARGV] == '1'",
  queued: "redis.call('ZCARD', queueKey)",
  running: "redis.call('SCARD', queueCurrentConcurrencyKey)",
  queueLimit: "redis.call('GET', queueConcurrencyLimitKey) or '1000000'",
  envQueued: "redis.call('ZCARD', envQueueKey)",
  envRunning: "redis.call('SCARD', envCurrentConcurrencyKey)",
  envLimit: "redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit",
  ...QUEUE_METRICS_PLAIN_CK_ZERO_EXTRAS,
  ...QUEUE_METRICS_TOTAL_GAUGE_EXTRAS,
});

// Enqueue fast-path gauge: the admission check already computed queueCurrent/envCurrent/
// queueLimit/envLimit, so reuse them (only 2 ZCARDs stay fresh). Fast path was taken, so
// cc < lim and thr is always 0 — reusing the effective queueLimit is fine (max() recovers raw).
const QUEUE_METRICS_ENQUEUE_FASTPATH_GAUGE_LUA = createMetricsGaugeComputeLua({
  enabledArg: "ARGV[#ARGV] == '1'",
  queued: "redis.call('ZCARD', queueKey)",
  running: "queueCurrent",
  queueLimit: "queueLimit",
  envQueued: "redis.call('ZCARD', envQueueKey)",
  envRunning: "envCurrent",
  envLimit: "envLimit",
  ...QUEUE_METRICS_PLAIN_CK_ZERO_EXTRAS,
  ...QUEUE_METRICS_TOTAL_GAUGE_EXTRAS,
});

// CK-health extras: distinct backlogged keys + most-starved head-of-line wait (ckIndex scores
// are per-subqueue oldest timestamps). Needs ckIndexKey/currentTime locals; clamps future scores.
const QUEUE_METRICS_CK_GAUGE_EXTRAS = {
  preamble: `local __ckhead = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
    local __ckwait = 0
    if #__ckhead > 0 then __ckwait = math.floor(math.max(0, (tonumber(currentTime) or 0) - (tonumber(__ckhead[2]) or 0))) end`,
  ckBacklogged: "redis.call('ZCARD', ckIndexKey)",
  ckMaxWaitMs: "__ckwait",
};

// CK enqueue variants of the two gauges above, extended with the CK-health tail.
const QUEUE_METRICS_CK_ENQUEUE_GAUGE_LUA = createMetricsGaugeComputeLua({
  enabledArg: "ARGV[#ARGV] == '1'",
  queued: "redis.call('ZCARD', queueKey)",
  running: "redis.call('SCARD', queueCurrentConcurrencyKey)",
  queueLimit: "redis.call('GET', queueConcurrencyLimitKey) or '1000000'",
  envQueued: "redis.call('ZCARD', envQueueKey)",
  envRunning: "redis.call('SCARD', envCurrentConcurrencyKey)",
  envLimit: "redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit",
  ...QUEUE_METRICS_CK_GAUGE_EXTRAS,
  ...QUEUE_METRICS_TOTAL_GAUGE_EXTRAS,
});

const QUEUE_METRICS_CK_ENQUEUE_FASTPATH_GAUGE_LUA = createMetricsGaugeComputeLua({
  enabledArg: "ARGV[#ARGV] == '1'",
  queued: "redis.call('ZCARD', queueKey)",
  running: "queueCurrent",
  queueLimit: "queueLimit",
  envQueued: "redis.call('ZCARD', envQueueKey)",
  envRunning: "envCurrent",
  envLimit: "envLimit",
  ...QUEUE_METRICS_CK_GAUGE_EXTRAS,
  ...QUEUE_METRICS_TOTAL_GAUGE_EXTRAS,
});

// CK dequeue: depth/running from the per-base-queue aggregate counters the run-queue already
// maintains (two O(1) GETs, not a per-variant scan). thr suppressed — an aggregate cc >= per-CK
// limit would over-report; per-CK throttle is caught by the per-subqueue enqueue gauges.
const QUEUE_METRICS_CK_DEQUEUE_GAUGE_LUA = createMetricsGaugeComputeLua({
  enabledArg: "ARGV[#ARGV] == '1'",
  queued: "redis.call('GET', lengthCounterKey) or '0'",
  running: "redis.call('GET', runningCounterKey) or '0'",
  queueLimit: "redis.call('GET', queueConcurrencyLimitKey) or '1000000'",
  envQueued: "redis.call('ZCARD', envQueueKey)",
  envRunning: "redis.call('SCARD', envCurrentConcurrencyKey)",
  envLimit: "redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit",
  throttledExpr: "false",
  ...QUEUE_METRICS_CK_GAUGE_EXTRAS,
  ...QUEUE_METRICS_TOTAL_GAUGE_EXTRAS,
});

const ckDeadLetterLua = (gatesLua: string, park = false) => `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueue = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local deadLetterQueueKey = KEYS[9]
local ckIndexKey = KEYS[10]
local lengthCounterKey = KEYS[11]
local runningCounterKey = KEYS[12]
local groupConcurrencyKey = KEYS[13]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local ckWildcardName = ARGV[3]
local keyPrefix = ARGV[4]
${gatesLua}

local rawPayload = redis.call('GET', messageKey)

local function decrFloored(key)
  if tonumber(redis.call('GET', key) or '0') > 0 then
    redis.call('DECR', key)
  end
end

-- Remove the message from the CK-specific queue. ZREM may be a no-op if the
-- message was already moved to currentConcurrency; only decr when it actually
-- removes something.
local removedFromZset = redis.call('ZREM', messageQueue, messageId)
redis.call('ZREM', envQueueKey, messageId)
if removedFromZset == 1 then
  decrFloored(lengthCounterKey)
  __gateQueuedDeltaRaw(keyPrefix, rawPayload, -1)
end

-- Rebalance CK index
local earliest = redis.call('ZRANGE', messageQueue, 0, 0, 'WITHSCORES')
if #earliest == 0 then
  redis.call('ZREM', ckIndexKey, messageQueueName)
else
  -- Keep a refused worker queue push's retry deadline, or this cancels its backoff.
  local indexScore = tonumber(earliest[2])
  local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. messageQueueName))
  if retryAt and retryAt > indexScore then indexScore = retryAt end
  redis.call('ZADD', ckIndexKey, indexScore, messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end

-- Add the message to the dead letter queue
redis.call('ZADD', deadLetterQueueKey, tonumber(redis.call('TIME')[1]), messageId)

-- Update the concurrency keys. DECR runningCounter only when SREM
-- currentDequeued actually removed an entry. The groupConcurrency SREM mirrors
-- the per-CK SREM.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
local removedFromDequeued = redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
if removedFromDequeued == 1 then
  decrFloored(runningCounterKey)
end
__gatesRelease(keyPrefix, rawPayload, messageId)
${park ? "return __wokenList()\n" : ""}`;

const ckAcknowledgeLua = (gatesLua: string, park = false) => `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local workerQueueKey = KEYS[9]
local ckIndexKey = KEYS[10]
local lengthCounterKey = KEYS[11]
local runningCounterKey = KEYS[12]
local groupConcurrencyKey = KEYS[13]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageKeyValue = ARGV[3]
local removeFromWorkerQueue = ARGV[4]
local ckWildcardName = ARGV[5]
local keyPrefix = ARGV[6]
${gatesLua}

local rawPayload = redis.call('GET', messageKey)

local function decrFloored(key)
  if tonumber(redis.call('GET', key) or '0') > 0 then
    redis.call('DECR', key)
  end
end

-- Remove the message from the message key
redis.call('DEL', messageKey)

-- Remove the message from the CK-specific queue. The ZREM is defensive — by
-- ack time the message is normally in currentConcurrency, not the zset — but
-- if it does remove something, the counter was tracking that entry so decr.
local removedFromZset = redis.call('ZREM', messageQueueKey, messageId)
redis.call('ZREM', envQueueKey, messageId)
if removedFromZset == 1 then
  decrFloored(lengthCounterKey)
  __gateQueuedDeltaRaw(keyPrefix, rawPayload, -1)
end

-- Rebalance CK index
local earliestInCkQueue = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliestInCkQueue == 0 then
  redis.call('ZREM', ckIndexKey, messageQueueName)
else
  -- Keep a refused worker queue push's retry deadline, or this cancels its backoff.
  local indexScore = tonumber(earliestInCkQueue[2])
  local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. messageQueueName))
  if retryAt and retryAt > indexScore then indexScore = retryAt end
  redis.call('ZADD', ckIndexKey, indexScore, messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestInCkIndex = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestInCkIndex == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestInCkIndex[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end

-- Update the concurrency keys. DECR runningCounter only when SREM
-- currentDequeued actually removed an entry (the message was in flight).
-- The groupConcurrency SREM mirrors the per-CK SREM so the group set drains
-- on every release path.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
local removedFromDequeued = redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
if removedFromDequeued == 1 then
  decrFloored(runningCounterKey)
end
__gatesRelease(keyPrefix, rawPayload, messageId)

-- Remove the message from the worker queue
if removeFromWorkerQueue == '1' then
  redis.call('LREM', workerQueueKey, 0, messageKeyValue)
end
${park ? "return __wokenList()\n" : ""}`;

const ckNackLua = (gatesLua: string, park = false) => `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local ckIndexKey = KEYS[9]
local lengthCounterKey = KEYS[10]
local runningCounterKey = KEYS[11]
local groupConcurrencyKey = KEYS[12]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageData = ARGV[3]
local messageScore = tonumber(ARGV[4])
local ckWildcardName = ARGV[5]
-- keyPrefix for prepending to variant names stored as values in ckIndex (lazy-init only)
local keyPrefix = ARGV[6]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[7]
${gatesLua}

local function decrFloored(key)
  if tonumber(redis.call('GET', key) or '0') > 0 then
    redis.call('DECR', key)
  end
end

-- Update the message data
redis.call('SET', messageKey, messageData)

-- Update the concurrency keys. nack only DECRs runningCounter, never INCRs it,
-- so we skip the eager lazy-init here (unlike releaseConcurrencyTracked, which
-- mirrors the same DECR pattern with init). A post-TTL nack's floored DECR
-- no-ops; the next dequeueMessageFromKeyTracked reseeds from current state.
-- The groupConcurrency SREM mirrors the per-CK SREM.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
local removedFromDequeued = redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
if removedFromDequeued == 1 then
  decrFloored(runningCounterKey)
end
__gatesRelease(keyPrefix, messageData, messageId)

-- Lazy-init lengthCounter if missing (e.g. expired via 24h TTL). nack re-queues a
-- message, which means lengthCounter must be present before we INCR. Without this,
-- a nack after counter expiry would create the counter at 1 and stay drifted until
-- next reset.
if redis.call('EXISTS', lengthCounterKey) == 0 then
  local total = 0
  local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
  for _, v in ipairs(variants) do
    total = total + tonumber(redis.call('ZCARD', keyPrefix .. v) or '0')
  end
  redis.call('SET', lengthCounterKey, total, 'EX', counterTtl)
end

-- Enqueue the message back into the CK-specific queue. INCR lengthCounter only if
-- it's a new entry (ZADD returns 1).
local added = redis.call('ZADD', messageQueueKey, messageScore, messageId)
if added == 1 then
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end
redis.call('ZADD', envQueueKey, messageScore, messageId)
if added == 1 then
  redis.call('INCR', lengthCounterKey)
end

-- Rebalance CK index
local earliest = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliest > 0 then
  -- Keep a refused worker queue push's retry deadline, or this cancels its backoff.
  local indexScore = tonumber(earliest[2])
  local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. messageQueueName))
  if retryAt and retryAt > indexScore then indexScore = retryAt end
  redis.call('ZADD', ckIndexKey, indexScore, messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end
${park ? "return __wokenList()\n" : ""}`;

const ckEnqueueLua = (gatesLua: string, park = false) => `
local masterQueueKey = KEYS[1]
local queueKey = KEYS[2]
local messageKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local ckIndexKey = KEYS[9]
-- Fast-path keys (KEYS 10-13)
local workerQueueKey = KEYS[10]
local queueConcurrencyLimitKey = KEYS[11]
local envConcurrencyLimitKey = KEYS[12]
local envConcurrencyLimitBurstFactorKey = KEYS[13]
-- Counter keys (KEYS 14-15)
local lengthCounterKey = KEYS[14]
local baseQueueKey = KEYS[15]
-- Total-cap keys (KEYS 16-17)
local groupConcurrencyKey = KEYS[16]
local totalConcurrencyLimitKey = KEYS[17]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local queueName = ARGV[1]
local messageId = ARGV[2]
local messageData = ARGV[3]
local messageScore = ARGV[4]
local ckWildcardName = ARGV[5]
-- Fast-path args (ARGV 6-10)
local messageKeyValue = ARGV[6]
local defaultEnvConcurrencyLimit = ARGV[7]
local defaultEnvConcurrencyBurstFactor = ARGV[8]
local currentTime = ARGV[9]
local enableFastPath = ARGV[10]
-- keyPrefix for prepending to variant names stored as values in ckIndex
local keyPrefix = ARGV[11]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[12]
local totalConcurrencyEnabled = ARGV[13] == '1'
local gatesEnabled = ARGV[14] == '1'
local concurrencyKeyLimitsEnabled = ARGV[15] == '1'

${QUEUE_METRICS_GAUGE_PRELUDE}
${gatesLua}

-- Fast path: check if we can skip the queue and go directly to worker queue
if enableFastPath == '1' then
  local available = redis.call('ZRANGEBYSCORE', queueKey, '-inf', currentTime, 'LIMIT', 0, 1)
  if #available == 0 then
    local envCurrent = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
    local envLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
    local envBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
    local envLimitWithBurst = math.floor(envLimit * envBurstFactor)

    if envCurrent < envLimitWithBurst then
      local queueCurrent = tonumber(redis.call('SCARD', queueCurrentConcurrencyKey) or '0')
      -- A per-key override on this key caps the fast path too, so an override lower than the
      -- queue's perKey cannot be bypassed while the variant is empty.
      local queueLimitRaw = __perKeyLimitRaw(concurrencyKeyLimitsEnabled, redis.call('GET', queueConcurrencyLimitKey), __ckLimitKeyFromVariant(queueKey))
      local queueLimit = math.min(tonumber(queueLimitRaw), envLimit)

      if queueCurrent < queueLimit then
        -- Total-cap gate: a fast-path admit consumes a group slot, so it must
        -- respect the env-clamped total limit. At the cap we fall through to the
        -- slow path (the message queues; the dequeue gate holds it).
        local totalAllowsFastPath = true
        if totalConcurrencyEnabled then
          local rawTotalLimit = __totalLimitRaw()
          if rawTotalLimit then
            local totalLimit = math.min(tonumber(rawTotalLimit), envLimit)
            if tonumber(redis.call('SCARD', groupConcurrencyKey) or '0') >= totalLimit then
              totalAllowsFastPath = false
            end
          end
        end

        local gateMsg = nil
        local gatesAllowFastPath = true
        if gatesEnabled and string.find(messageData, '"gates"', 1, true) then
          local okDecode, decoded = pcall(cjson.decode, messageData)
          if okDecode and type(decoded) == 'table' and decoded.gates then
            gateMsg = decoded
            gatesAllowFastPath = __gatesHaveCapacity(keyPrefix, decoded, messageId, envLimit, nil, nil, concurrencyKeyLimitsEnabled)
          end
        end

        -- Push first, and take the slot only if the push succeeded: Redis keeps a script's
        -- earlier writes when a later command fails, so a refused push after the SADDs would
        -- leave the run holding a slot on no queue. A refused push falls through to the slow path.
        if totalAllowsFastPath and gatesAllowFastPath and type(redis.pcall('RPUSH', workerQueueKey, messageKeyValue)) == 'number' then
          redis.call('SET', messageKey, messageData)
          redis.call('SADD', queueCurrentConcurrencyKey, messageId)
          redis.call('SADD', envCurrentConcurrencyKey, messageId)
          if totalConcurrencyEnabled then
            redis.call('SADD', groupConcurrencyKey, messageId)
          end
          if gateMsg then
            __gatesAcquire(keyPrefix, gateMsg, messageId)
          end
${QUEUE_METRICS_CK_ENQUEUE_FASTPATH_GAUGE_LUA}
          -- Fast-path skips the CK variant zset entirely; lengthCounter is unchanged.
          -- runningCounter is bumped later by dequeueMessageFromKeyTracked when the
          -- worker pulls the message from the worker queue.
          return __qmret(1)
        end
      end
    end
  end
end

-- Slow path: normal enqueue
redis.call('SET', messageKey, messageData)

-- Lazy-init lengthCounter from existing ckIndex variants (once per base queue per 24h).
-- The 24h TTL means the counter periodically re-anchors to truth, bounding any drift
-- that accumulated during rolling-deploy overlap windows.
-- Run BEFORE the ZADD so we capture pre-state; the subsequent INCR accounts for the new message.
-- The counter tracks ONLY CK-variant messages — the read path adds ZCARD(base) separately,
-- so the base zset is intentionally excluded here.
if redis.call('EXISTS', lengthCounterKey) == 0 then
  local total = 0
  local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
  for _, v in ipairs(variants) do
    total = total + tonumber(redis.call('ZCARD', keyPrefix .. v) or '0')
  end
  redis.call('SET', lengthCounterKey, total, 'EX', counterTtl)
end

-- INCR is gated on ZADD returning 1 (new entry). A duplicate enqueue (same messageId
-- already in the variant zset) returns 0 and must not bump the counter.
local added = redis.call('ZADD', queueKey, messageScore, messageId)
redis.call('ZADD', envQueueKey, messageScore, messageId)
if added == 1 then
  redis.call('INCR', lengthCounterKey)
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end

-- Rebalance CK index. A variant whose worker queue push was just refused keeps its retry
-- deadline: its next run is usually due, and putting that score back would cancel the backoff.
local earliest = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')
if #earliest > 0${
  park
    ? `
  -- Keep a parked (or retrying) key's entry while its head is unchanged; reset it only when this
  -- run is the new head or the key has no entry yet.
  and (earliest[1] == messageId or not redis.call('ZSCORE', ckIndexKey, queueName))`
    : ""
} then
  local indexScore = tonumber(earliest[2])
  local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. queueName))
  if retryAt and retryAt > indexScore then indexScore = retryAt end
  redis.call('ZADD', ckIndexKey, indexScore, queueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx > 0 then
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if queueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, queueName)
end

-- Update the concurrency keys. The groupConcurrency SREM mirrors the per-CK SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, messageData, messageId)
${QUEUE_METRICS_CK_ENQUEUE_GAUGE_LUA}

return __qmret(0)
      `;

const ckEnqueueWithTtlLua = (gatesLua: string, park = false) => `
local masterQueueKey = KEYS[1]
local queueKey = KEYS[2]
local messageKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local ttlQueueKey = KEYS[9]
local ckIndexKey = KEYS[10]
-- Fast-path keys (KEYS 11-14)
local workerQueueKey = KEYS[11]
local queueConcurrencyLimitKey = KEYS[12]
local envConcurrencyLimitKey = KEYS[13]
local envConcurrencyLimitBurstFactorKey = KEYS[14]
-- Counter keys (KEYS 15-16)
local lengthCounterKey = KEYS[15]
local baseQueueKey = KEYS[16]
-- Total-cap keys (KEYS 17-18)
local groupConcurrencyKey = KEYS[17]
local totalConcurrencyLimitKey = KEYS[18]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local queueName = ARGV[1]
local messageId = ARGV[2]
local messageData = ARGV[3]
local messageScore = ARGV[4]
local ttlMember = ARGV[5]
local ttlScore = ARGV[6]
local ckWildcardName = ARGV[7]
-- Fast-path args (ARGV 8-12)
local messageKeyValue = ARGV[8]
local defaultEnvConcurrencyLimit = ARGV[9]
local defaultEnvConcurrencyBurstFactor = ARGV[10]
local currentTime = ARGV[11]
local enableFastPath = ARGV[12]
-- keyPrefix for prepending to variant names stored as values in ckIndex
local keyPrefix = ARGV[13]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[14]
local totalConcurrencyEnabled = ARGV[15] == '1'
local gatesEnabled = ARGV[16] == '1'
local concurrencyKeyLimitsEnabled = ARGV[17] == '1'

${QUEUE_METRICS_GAUGE_PRELUDE}
${gatesLua}

-- Fast path: check if we can skip the queue and go directly to worker queue
if enableFastPath == '1' then
  local available = redis.call('ZRANGEBYSCORE', queueKey, '-inf', currentTime, 'LIMIT', 0, 1)
  if #available == 0 then
    local envCurrent = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
    local envLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
    local envBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
    local envLimitWithBurst = math.floor(envLimit * envBurstFactor)

    if envCurrent < envLimitWithBurst then
      local queueCurrent = tonumber(redis.call('SCARD', queueCurrentConcurrencyKey) or '0')
      -- A per-key override on this key caps the fast path too, so an override lower than the
      -- queue's perKey cannot be bypassed while the variant is empty.
      local queueLimitRaw = __perKeyLimitRaw(concurrencyKeyLimitsEnabled, redis.call('GET', queueConcurrencyLimitKey), __ckLimitKeyFromVariant(queueKey))
      local queueLimit = math.min(tonumber(queueLimitRaw), envLimit)

      if queueCurrent < queueLimit then
        -- Total-cap gate: see enqueueMessageCkTracked.
        local totalAllowsFastPath = true
        if totalConcurrencyEnabled then
          local rawTotalLimit = __totalLimitRaw()
          if rawTotalLimit then
            local totalLimit = math.min(tonumber(rawTotalLimit), envLimit)
            if tonumber(redis.call('SCARD', groupConcurrencyKey) or '0') >= totalLimit then
              totalAllowsFastPath = false
            end
          end
        end

        local gateMsg = nil
        local gatesAllowFastPath = true
        if gatesEnabled and string.find(messageData, '"gates"', 1, true) then
          local okDecode, decoded = pcall(cjson.decode, messageData)
          if okDecode and type(decoded) == 'table' and decoded.gates then
            gateMsg = decoded
            gatesAllowFastPath = __gatesHaveCapacity(keyPrefix, decoded, messageId, envLimit, nil, nil, concurrencyKeyLimitsEnabled)
          end
        end

        -- Push first, and take the slot only if the push succeeded: Redis keeps a script's
        -- earlier writes when a later command fails, so a refused push after the SADDs would
        -- leave the run holding a slot on no queue. A refused push falls through to the slow path.
        if totalAllowsFastPath and gatesAllowFastPath and type(redis.pcall('RPUSH', workerQueueKey, messageKeyValue)) == 'number' then
          redis.call('SET', messageKey, messageData)
          redis.call('SADD', queueCurrentConcurrencyKey, messageId)
          redis.call('SADD', envCurrentConcurrencyKey, messageId)
          if totalConcurrencyEnabled then
            redis.call('SADD', groupConcurrencyKey, messageId)
          end
          if gateMsg then
            __gatesAcquire(keyPrefix, gateMsg, messageId)
          end
${QUEUE_METRICS_CK_ENQUEUE_FASTPATH_GAUGE_LUA}
          return __qmret(1)
        end
      end
    end
  end
end

-- Slow path: normal enqueue
redis.call('SET', messageKey, messageData)

-- Lazy-init lengthCounter from existing ckIndex variants (once per base queue per 24h).
-- See enqueueMessageCkTracked for the TTL rationale.
if redis.call('EXISTS', lengthCounterKey) == 0 then
  local total = 0
  local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
  for _, v in ipairs(variants) do
    total = total + tonumber(redis.call('ZCARD', keyPrefix .. v) or '0')
  end
  redis.call('SET', lengthCounterKey, total, 'EX', counterTtl)
end

-- INCR is gated on ZADD returning 1 (new entry).
local added = redis.call('ZADD', queueKey, messageScore, messageId)
redis.call('ZADD', envQueueKey, messageScore, messageId)
redis.call('ZADD', ttlQueueKey, ttlScore, ttlMember)
if added == 1 then
  redis.call('INCR', lengthCounterKey)
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end

-- Rebalance CK index. A variant whose worker queue push was just refused keeps its retry
-- deadline: its next run is usually due, and putting that score back would cancel the backoff.
local earliest = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')
if #earliest > 0${
  park
    ? `
  -- Keep a parked (or retrying) key's entry while its head is unchanged; reset it only when this
  -- run is the new head or the key has no entry yet.
  and (earliest[1] == messageId or not redis.call('ZSCORE', ckIndexKey, queueName))`
    : ""
} then
  local indexScore = tonumber(earliest[2])
  local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. queueName))
  if retryAt and retryAt > indexScore then indexScore = retryAt end
  redis.call('ZADD', ckIndexKey, indexScore, queueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx > 0 then
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if queueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, queueName)
end

-- Update the concurrency keys. The groupConcurrency SREM mirrors the per-CK SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, messageData, messageId)
${QUEUE_METRICS_CK_ENQUEUE_GAUGE_LUA}

return __qmret(0)
      `;

/** Injected queue-metrics stream emitter; all calls are no-ops when metrics are disabled. */
export interface RunQueueMetricsEmitter {
  enabledSync(): boolean;
  /** enabled AND sampled-in; gates high-frequency sampled emissions (the Lua gauge). */
  sampledSync(): boolean;
  /** Counter event (cumulative odometer). */
  emit(shardKey: string, fields: Record<string, string | number>): void;
  /** Gauge snapshot read inside the queue-op Lua and returned on the reply. */
  emitGauge(shardKey: string, fields: Record<string, string | number>): void;
}

export type RunQueueOptions = {
  name: string;
  tracer: Tracer;
  redis: RedisOptions;
  /** Worker queue overrides JSON. Defaults to RUN_ENGINE_WORKER_QUEUE_OVERRIDES. */
  workerQueueOverrides?: string;
  defaultEnvConcurrency: number;
  defaultEnvConcurrencyBurstFactor?: number;
  windowSize?: number;
  keys: RunQueueKeyProducer;
  queueSelectionStrategy: RunQueueSelectionStrategy;
  verbose?: boolean;
  logger?: Logger;
  logLevel?: LogLevel;
  retryOptions?: RetryOptions;
  shardCount?: number;
  masterQueueConsumersDisabled?: boolean;
  /**
   * Wait between master queue sweeps. A function is read before every wait, so the interval can
   * change without a restart: a number overrides it, clamped to 500ms-60s; undefined uses
   * masterQueueConsumersIntervalFallbackMs as given. A throw or non-finite result keeps the last good
   * interval, or uses the fallback before any good read.
   */
  masterQueueConsumersIntervalMs?: number | MasterQueueConsumersIntervalRead;
  /**
   * The configured interval for a function: used as given when it returns undefined (no override)
   * and when a read fails before any read has succeeded. Defaults to 500ms.
   */
  masterQueueConsumersIntervalFallbackMs?: number;
  masterQueueCooloffPeriodMs?: number;
  masterQueueCooloffCountThreshold?: number;
  /**
   * Read once at the start of every sweep, so the cooloff can change without a restart: a number
   * overrides masterQueueCooloffCountThreshold or masterQueueCooloffPeriodMs, clamped to
   * MASTER_QUEUE_COOLOFF_OVERRIDE_BOUNDS; undefined uses the configured value. A throw or a
   * non-finite value keeps the last good setting.
   */
  masterQueueCooloffOverrides?: MasterQueueCooloffRead;
  /**
   * Read once at the start of every sweep: whether the sweep acts on the reason the dequeue script
   * refused (an env at its limit skips the env's other queues for the rest of the sweep; a queue at
   * its own limit cools off at once, only when slotWakeupsEnabled is on too, since that park relies
   * on the wake-ups to end early). Absent or undefined: off. A throw keeps the last good value
   * (off before any). Refusals are counted in runqueue.sweep.refused either way.
   */
  masterQueueSkipRefusedEnabled?: () => boolean | undefined;
  /**
   * Read per call: whether freeing or raising capacity wakes the queue (schedules its processing
   * job, which ignores cooloff). Covers releaseAllConcurrency, the dead-letter branch of a nack,
   * a raised or removed queue limit and a new or raised per-key override. Absent or undefined: off,
   * which keeps those paths as they were (no wake, no read of the old limit). A throw keeps the
   * last good value (off before any).
   */
  slotWakeupsEnabled?: () => boolean | undefined;
  masterQueueConsumerDequeueCount?: number;
  processWorkerQueueDebounceMs?: number;
  /**
   * Per-script call counts and latency (`runqueue.script.*`) and `runqueue.dequeue.wait`, tagged
   * by caller path. Off by default: it wraps every script call.
   */
  scriptMetricsEnabled?: boolean;
  /**
   * TTL (seconds) applied to the per-base-queue lengthCounter/runningCounter on
   * lazy-init. Bounds the maximum window for any drift accumulated during a
   * rolling-deploy v1/v2 overlap. INCR/DECR do NOT extend the TTL, so the
   * counter expires this long after init regardless of activity, and the next
   * CK operation re-anchors from ckIndex. Default: 86400 (24h).
   */
  counterTtlSeconds?: number;
  /**
   * When true, queues maintain a per-base-queue groupConcurrency SET (total in-flight
   * across all key variants AND keyless runs) and enforce the queue's total concurrency
   * limit at admit time. V2 concurrency semantics (a limit's `total` bound, including
   * total-only declarations) are enforced solely through this flag: with it off, a
   * total-only limit caps nothing. Default false: admit paths are byte-identical to before, and
   * only the release-side SREM mirror runs (a no-op on an absent set), so the flag can
   * be flipped on a fleet that has fully rolled onto this build without draining queues.
   *
   * Runs already in flight when the flag turns on are not in the set, so a queue can
   * transiently exceed its total limit by the number of those runs. The excess is
   * one-time and self-corrects as each pre-flag run completes (its release mirror
   * no-ops), after which the limit is enforced exactly.
   *
   * A release path that misses the group mirror (an instance on an older build during
   * rollout) leaves the member behind, briefly under-admitting. The dequeue gate
   * reconciles: when a queue sits at its total, members whose message key no longer
   * exists or who are absent from their home currentConcurrency set are pruned, so
   * such leaks clear within seconds instead of blocking the queue, including runs
   * that dead-lettered or suspended through a mirror-less path. Enabling only after
   * every instance runs this build avoids the noise but is no longer load-bearing
   * for correctness.
   */
  totalConcurrencyEnabled?: boolean;
  /**
   * When true, admit paths enforce the gates carried in a message's payload: the run
   * must also have capacity in, and holds a slot in, each gate queue until release.
   * Default false: gated messages admit as if they had no gates. Release-side gate
   * removal is payload-driven and always on, so slots acquired while the flag was on
   * drain correctly after it is turned off, with the same message-key self-heal as
   * the total cap covering releases from builds without the mirror.
   */
  gatesEnabled?: boolean;
  /**
   * When true, a per-key override set through the override API (the variant's ckLimit
   * key) caps that key's pool instead of the limit's perKey: the concurrency-key dequeue
   * reads it for the run's own queue and the gate helper reads it for gates that inherit
   * the run's key. A pool paused as perKey 0 stays paused. Default false: overrides are
   * stored but not enforced, so the feature can ship dark and be enabled per deployment.
   */
  concurrencyKeyLimitsEnabled?: boolean;
  /**
   * Bounds for the admit-time reconcile that prunes leaked members from a saturated
   * groupConcurrency or gate set (see totalConcurrencyEnabled). Each dequeue script
   * runs at most `maxPassesPerDequeue` passes; a pass inspects one SSCAN page of
   * `scanCount` members and then puts the set on a `lockTtlSeconds` cooldown during
   * which further saturated dequeues skip it, so a saturated fleet spends a tunable,
   * bounded slice of Redis main-thread time on self-heal. The budget bounds passes,
   * not cooldown probes: a script still issues one SET NX per saturated set it meets.
   * `enabled: false` turns pruning off entirely: a leaked member then holds its set at
   * the limit until removed by hand, and the skip is still counted so the saturation
   * stays visible. Defaults: enabled, 100 members, 10s, 2 passes.
   */
  reconcile?: {
    enabled?: boolean;
    scanCount?: number;
    lockTtlSeconds?: number;
    maxPassesPerDequeue?: number;
  };
  /**
   * When enabled, a concurrency-key sub-queue whose head run is blocked at a full gate does
   * not use up a slot of the dequeue's candidate window: the dequeue reads up to
   * `readMultiplier` windows of candidates (default 10, 2-20) to make up for them, and a
   * sub-queue blocked on the same head and pool as last time is passed over without its
   * payload being read. Blocked sub-queues keep their 1s retry. A dequeue that reads
   * further backs off more saturated pools at once, so with this on it always gets 6
   * reconcile passes and may go on, over at most 30 sets, until it has scanned 6 passes'
   * worth of `scanCount` members, whatever `readMultiplier` is: a larger
   * `maxPassesPerDequeue` is kept and zero stays zero. Applies to the concurrency-key
   * dequeue.
   * Default disabled, and nothing is read or written for it while it is.
   */
  gateSkipAhead?: {
    enabled?: boolean;
    readMultiplier?: number;
    /**
     * Gate parking (needs skip-ahead). While on, a gate-blocked sub-queue is not retried every
     * second: it is parked for about `parked / rechecksPerSecond` seconds, where `parked` is how
     * many sub-queues on the queue are waiting, between 1s and `maxMs()`, and no later than its
     * head run's TTL. It also waits on its pool, and a slot freed there by a gate release or a
     * reconcile prune makes the oldest few waiters due at once. So a queue re-reads about
     * `rechecksPerSecond` blocked sub-queues a second, however many there are, up to
     * `rechecksPerSecond * maxMs / 1000` of them. A queue with fewer than `rechecksPerSecond`
     * sub-queues waiting or being read keeps the 1s retry and records no waiter, since its park would be the
     * 1s floor, unless its pool parked a key at or above that rate in the last `maxMs` (up to
     * `2 * maxMs`):
     * then its keys keep being parked and woken, so the end of a draining backlog is not left
     * to the retry. Capacity freed any other way (a limit raised, gates switched off, a run of
     * the gate's own queue finishing, a waiter past a pool's oldest 1000) is found when the park
     * ends.
     */
    park?: {
      /**
       * Read on every call that could park or wake. While it returns false (the default), the
       * call runs exactly the scripts and arguments it runs without parking. Sub-queues parked
       * before a switch-off are then not woken; they come due when their park ends, at most the
       * longest park in force when they were parked.
       */
      active?: () => boolean;
      /** Default 50 a second (1-10,000). */
      rechecksPerSecond?: number;
      /** The longest park, read on every parking dequeue. Default 60,000 ms (1,000-600,000). */
      maxMs?: () => number | undefined;
    };
  };
  /**
   * Read on every concurrency-key dequeue: the most runs one concurrency key may take in a
   * call. 1 (the default, and what an unset, non-finite or throwing read gives) takes one run a
   * key. Above 1, the budget the first pass leaves goes to the keys that took a run in it, in
   * even shares, so a queue with fewer busy keys than the call's budget is not held to one run a
   * key per call. Clamped to 1-100.
   */
  ckMaxRunsPerKey?: () => number | undefined;
  workerOptions?: {
    pollIntervalMs?: number;
    immediatePollIntervalMs?: number;
    shutdownTimeoutMs?: number;
    concurrency?: WorkerConcurrencyOptions;
    disabled?: boolean;
  };
  meter?: Meter;
  /** When set, enqueue/dequeue/ack/nack/dlq emit queue-metrics events (gated on the emitter's flag). */
  queueMetrics?: RunQueueMetricsEmitter;
  dequeueBlockingTimeoutSeconds?: number;
  /**
   * Read on every blocking pop: reuse idle connections instead of opening one per pop. Off when
   * unset. Only pops that blockingPopDeadlineEnabled covers are pooled: a pooled connection can
   * have died silently, and only the deadline gets a pop off it.
   */
  blockingPopPoolEnabled?: () => boolean;
  /**
   * Read on every release of a pooled connection: the most idle connections to keep. Unset (or
   * undefined) keeps 50. Clamped to 0 to MAX_IDLE_BLOCKING_DEQUEUE_CLIENTS_LIMIT. Lowering it closes
   * releases past the new limit; connections already idle above it close on the first sweep after
   * they pass the idle timeout, so within about 45 s.
   */
  blockingPopPoolMaxIdle?: () => number | undefined;
  /**
   * Read on every blocking pop: give up on a pop with no reply by its timeout plus a margin, so a
   * connection whose link died silently doesn't hang it. A run whose reply still arrives after that
   * point is put back on its worker queue; one whose reply never arrives is left to the
   * stranded-run reclaim. Off when unset.
   */
  blockingPopDeadlineEnabled?: () => boolean;
  concurrencySweeper?: {
    scanSchedule?: string;
    scanJitterInMs?: number;
    processMarkedSchedule?: string;
    processMarkedJitterInMs?: number;
    /** SCAN COUNT hint per call while looking for currentConcurrency sets */
    scanCount?: number;
    callback: ConcurrencySweeperCallback;
    /** Called once a sweep has passed every page to `callback`. Errors are logged, not thrown. */
    onSweepComplete?: (sweep: ConcurrencySweep) => Promise<void>;
  };
  /** TTL system for automatic run expiration */
  ttlSystem?: {
    /** Number of shards for TTL sorted sets (default: same as queue shards) */
    shardCount?: number;
    /** How often to poll each shard for expired runs (ms, default: 1000) */
    pollIntervalMs?: number;
    /** Max number of runs to expire per poll per shard (default: 100) */
    batchSize?: number;
    /** Whether TTL consumers (polling loops) are disabled on this instance (default: false) */
    consumersDisabled?: boolean;
    /** Key suffix for TTL worker's queue sorted set (relative to RunQueue keyPrefix) */
    workerQueueSuffix: string;
    /** Key suffix for TTL worker's items hash (relative to RunQueue keyPrefix) */
    workerItemsSuffix: string;
    /** Visibility timeout for TTL worker jobs (ms, default: 30000) */
    visibilityTimeoutMs?: number;
  };
};

/**
 * Identifies one concurrency sweep. Sequence numbers increase per RunQueue instance. `incomplete` is
 * set when part of the sweep failed or was skipped, so some runs holding a slot were never seen.
 */
export type ConcurrencySweep = { sequence: number; incomplete?: boolean };

/**
 * Names one run's message. The environment id is not part of the message key; it says which
 * partition holds the message once there is more than one.
 */
export type RunQueueMessageRef = { orgId: string; environmentId: string; messageId: string };

type ConcurrencySweeperCallback = (
  runIds: string[],
  sweep?: ConcurrencySweep
) => Promise<Array<{ id: string; orgId: string; environmentId: string }>>;

type DequeuedMessage = {
  messageId: string;
  messageScore: string;
  message: OutputPayload;
  workerQueueLength?: number;
};

type DequeuedWorkerQueueMessage = DequeuedMessage & {
  workerQueue: string;
  selectedWorkerQueueLength: number;
};

type MarkedRun = {
  orgId: string;
  /** Missing for entries written before marked runs carried it. */
  environmentId?: string;
  messageId: string;
  score: number;
};

const defaultRetrySettings = {
  maxAttempts: 12,
  factor: 2,
  minTimeoutInMs: 1_000,
  maxTimeoutInMs: 3_600_000,
  randomize: true,
};

const workerCatalog = {
  processQueueForWorkerQueue: {
    schema: z.object({
      queueKey: z.string(),
      environmentId: z.string(),
    }),
    visibilityTimeoutMs: 30_000,
  },
  scanConcurrencySets: {
    schema: CronSchema,
    visibilityTimeoutMs: 60_000 * 5,
    cron: "*/10 * * * *",
    jitterInMs: 60_000,
    retry: {
      maxAttempts: 1,
    },
  },
  processMarkedRuns: {
    schema: CronSchema,
    visibilityTimeoutMs: 60_000 * 5,
    cron: "*/5 * * * *",
    jitterInMs: 30_000,
    retry: {
      maxAttempts: 1,
    },
  },
};

type QueueCooloffState =
  | {
      _tag: "normal";
      consecutiveFailures: number;
    }
  | {
      _tag: "cooloff";
      cooloffExpiresAt: number;
    };

/**
 * RunQueue – the queue that's used to process runs
 */
export class RunQueue {
  private retryOptions: RetryOptions;
  private subscriber: Redis;
  private luaDebugSubscriber: Redis;
  private logger: Logger;
  public redis: Redis;
  public keys: RunQueueKeyProducer;
  private queueSelectionStrategy: RunQueueSelectionStrategy;
  private shardCount: number;
  private counterTtlSeconds: number;
  private abortController: AbortController;
  // BLPOP holds its connection until it returns, so each concurrent blocking pop needs its own.
  // Reusing them saves a connect, TLS handshake, AUTH and QUIT per pop.
  // Oldest first; a pop takes the most recently returned one.
  #idleBlockingDequeueClients: { client: Redis; idleSince: number }[] = [];
  #idleBlockingDequeueClientReaper: ReturnType<typeof globalThis.setInterval>;
  private _blockingPopConnections: Counter;
  private _blockingPopDiscards: Counter;
  private _blockingPopDeadlines: Counter;
  private worker: Worker<typeof workerCatalog>;
  private workerQueueResolver: WorkerQueueResolver;
  private _observableWorkerQueues: Set<string> = new Set();
  private _meter: Meter;
  private _queueCooloffStates: Map<string, QueueCooloffState> = new Map();
  /** ARGV tail shared by both dequeue scripts: enabled, scanCount, lockTtl, maxPasses. */
  private reconcileArgs: [string, string, string, string];
  /** Dequeue script ARGV: the skip-ahead read multiplier, "0" when skip-ahead is disabled. */
  private gateSkipAheadArg: string;
  /** Gate parking's switch, rate and longest park; undefined when skip-ahead is off. */
  private gatePark:
    | { active: () => boolean; rechecksPerSecond: number; maxMs: () => number | undefined }
    | undefined;
  /** Each script's base text, so the parking pass defines only the scripts parking changes. */
  #baseScripts = new Map<string, string>();
  private _gateSkipAheadExhausted: Counter;
  private _gateParkBlocks: Counter;
  private _sweepRefused: Counter;
  #masterQueueSkipRefusedLastGood = false;
  #slotWakeupsLastGood = false;
  private _gateParkLength: Counter;
  private _gateParkBacklog: Histogram;
  private _dequeueScriptDuration: Histogram;
  private _scriptMetrics: RunQueueScriptMetrics;
  private _reconcilePasses: Counter;
  private _reconcileSkipped: Counter;
  private _reconcileScanned: Counter;
  private _reconcilePruned: Counter;
  private _reconcileUnblocked: Counter;
  private _strandedCheckUnknown: Histogram;
  private _concurrencySweepSequence = 0;

  constructor(public readonly options: RunQueueOptions) {
    this.shardCount = options.shardCount ?? 2;
    this.counterTtlSeconds = options.counterTtlSeconds ?? 86400;
    this.reconcileArgs = [
      (options.reconcile?.enabled ?? true) ? "1" : "0",
      String(boundedInt(options.reconcile?.scanCount, 100, 1, 10_000)),
      String(boundedInt(options.reconcile?.lockTtlSeconds, 10, 1, 86_400)),
      String(boundedInt(options.reconcile?.maxPassesPerDequeue, 2, 0, 10_000)),
    ];
    this.gateSkipAheadArg = options.gateSkipAhead?.enabled
      ? String(boundedInt(options.gateSkipAhead.readMultiplier, 10, 2, 20))
      : "0";
    const park = options.gateSkipAhead?.park;
    this.gatePark =
      options.gateSkipAhead?.enabled && park?.active
        ? {
            active: park.active,
            rechecksPerSecond: boundedInt(park.rechecksPerSecond, 50, 1, 10_000),
            maxMs: park.maxMs ?? (() => undefined),
          }
        : undefined;
    this.retryOptions = options.retryOptions ?? defaultRetrySettings;
    this.redis = createRedisClient(options.redis, {
      onError: (error) => {
        this.logger.error(`RunQueue redis client error:`, {
          error,
          keyPrefix: options.redis.keyPrefix,
        });
      },
    });
    this.logger = options.logger ?? new Logger("RunQueue", options.logLevel ?? "info");

    this.workerQueueResolver = new WorkerQueueResolver({
      logger: this.logger,
      overrideConfig: options.workerQueueOverrides,
    });
    this._meter = options.meter ?? getMeter("run-queue");
    this._scriptMetrics = new RunQueueScriptMetrics(
      this._meter,
      options.scriptMetricsEnabled ?? false
    );

    const workerQueueObservableGauge = this._meter.createObservableGauge(
      "runqueue.workerQueue.length",
      {
        description: "The number of messages in the worker queue",
        unit: "messages",
        valueType: ValueType.INT,
      }
    );

    const masterQueueObservableGauge = this._meter.createObservableGauge(
      "runqueue.masterQueue.length",
      {
        description: "The number of queues in the master queue shard",
        unit: "queues",
        valueType: ValueType.INT,
      }
    );

    workerQueueObservableGauge.addCallback(this.#updateWorkerQueueLength.bind(this));
    masterQueueObservableGauge.addCallback(this.#updateMasterQueueLength.bind(this));

    this._dequeueScriptDuration = this._meter.createHistogram("runqueue.dequeue.script.duration", {
      description:
        "Wall-clock latency of one dequeue Lua script execution, split by whether a reconcile pass ran and by caller path",
      unit: "ms",
      valueType: ValueType.DOUBLE,
    });
    this._gateSkipAheadExhausted = this._meter.createCounter("runqueue.gate.skip_ahead_exhausted", {
      description:
        "Dequeue calls that used up their whole read stepping over gate-blocked sub-queues, with more sub-queues still due",
      unit: "calls",
      valueType: ValueType.INT,
    });
    this._sweepRefused = this._meter.createCounter("runqueue.sweep.refused", {
      description:
        "Master queue sweep dequeue calls the script refused at a limit, by reason (env: the env at its limit; queue: the queue at its own limit) and acted (env: masterQueueSkipRefusedEnabled is on, so the sweep skipped the env's remaining queues; queue: that flag and runQueueSlotWakeupsEnabled are on, so the queue was cooled off at once). Concurrency-key queues don't report a reason and aren't counted",
      unit: "calls",
      valueType: ValueType.INT,
    });
    this._gateParkBlocks = this._meter.createCounter("runqueue.gate.park.blocks", {
      description:
        "Gate-blocked sub-queues a parking dequeue handled, by outcome: parked (waits on its pool), retried_below_rate (fewer waiting than the park rate, back in 1s with no waiter) or retried_no_pool (no pool to wait on, back in 1s)",
      unit: "sub-queues",
      valueType: ValueType.INT,
    });
    this._gateParkLength = this._meter.createCounter("runqueue.gate.park.length", {
      description:
        "Parks by length after the longest-park and TTL clamps: le_1s, le_5s, le_15s, le_30s or gt_30s",
      unit: "parks",
      valueType: ValueType.INT,
    });
    this._gateParkBacklog = this._meter.createHistogram("runqueue.gate.park.backlog", {
      description:
        "The count a parking dequeue sizes parks by, once per call that met a full pool with one to wait on: the queue's sub-queues not yet due plus those the call read and had not yet handled (runnable ones and one read-ahead included), so an upper bound on its blocked backlog",
      unit: "sub-queues",
      valueType: ValueType.INT,
      advice: { explicitBucketBoundaries: GATE_PARK_BACKLOG_BUCKETS },
    });
    this._reconcilePasses = this._meter.createCounter("runqueue.reconcile.passes", {
      description: "Reconcile passes over saturated concurrency sets, by set kind",
      unit: "passes",
      valueType: ValueType.INT,
    });
    this._reconcileSkipped = this._meter.createCounter("runqueue.reconcile.skipped", {
      description:
        "Reconcile attempts skipped, by reason: set on cooldown from a recent pass, per-script pass budget spent, or reconcile disabled",
      unit: "attempts",
      valueType: ValueType.INT,
    });
    this._reconcileScanned = this._meter.createCounter("runqueue.reconcile.scanned", {
      description: "Concurrency set members inspected by reconcile passes",
      unit: "members",
      valueType: ValueType.INT,
    });
    this._reconcilePruned = this._meter.createCounter("runqueue.reconcile.pruned", {
      description:
        "Leaked members removed by reconcile, by rule (message key gone vs absent from home set)",
      unit: "members",
      valueType: ValueType.INT,
    });
    this._strandedCheckUnknown = this._meter.createHistogram("runqueue.stranded_check.unknown", {
      description:
        "Stranded-run checks that skipped the worker-queue scan because the list was longer than the bound, by list length",
      unit: "entries",
      valueType: ValueType.INT,
    });
    this._reconcileUnblocked = this._meter.createCounter("runqueue.reconcile.unblocked", {
      description: "Reconcile passes whose pruning brought a saturated set back under its limit",
      unit: "passes",
      valueType: ValueType.INT,
    });
    this._blockingPopConnections = this._meter.createCounter("runqueue.blocking_pop.connections", {
      description:
        "Connections blocking worker-queue pops ran on, by whether a pooled one was reused",
      unit: "connections",
      valueType: ValueType.INT,
    });
    this._blockingPopDiscards = this._meter.createCounter("runqueue.blocking_pop.discards", {
      description: "Blocking-pop connections closed instead of pooled or reused, by reason",
      unit: "connections",
      valueType: ValueType.INT,
    });
    this._blockingPopDeadlines = this._meter.createCounter("runqueue.blocking_pop.deadlines", {
      description:
        "Blocking pops that passed their deadline, and what happened to replies that arrived after it, by event",
      unit: "pops",
      valueType: ValueType.INT,
    });
    this._meter
      .createObservableGauge("runqueue.blocking_pop.idle_connections", {
        description: "Idle pooled blocking-pop connections",
        unit: "connections",
        valueType: ValueType.INT,
      })
      .addCallback((result) => result.observe(this.#idleBlockingDequeueClients.length));

    this.abortController = new AbortController();
    // Closes stale idle connections, and all of them once pooling is off, when no pop comes along
    // to do it.
    this.#idleBlockingDequeueClientReaper = globalThis.setInterval(
      () => this.#reapIdleBlockingDequeueClients(),
      BLOCKING_POP_IDLE_REAP_INTERVAL_MS
    );
    this.#idleBlockingDequeueClientReaper.unref();

    this.keys = options.keys;
    this.queueSelectionStrategy = options.queueSelectionStrategy;

    this.subscriber = this.redis.duplicate();
    this.luaDebugSubscriber = this.redis.duplicate();

    this.worker = new Worker({
      name: "run-queue-worker",
      redisOptions: {
        ...options.redis,
        keyPrefix: `${options.redis.keyPrefix}:worker`,
      },
      catalog: {
        ...workerCatalog,
        scanConcurrencySets: {
          ...workerCatalog.scanConcurrencySets,
          cron: options.concurrencySweeper?.scanSchedule ?? workerCatalog.scanConcurrencySets.cron,
          jitterInMs:
            options.concurrencySweeper?.scanJitterInMs ??
            workerCatalog.scanConcurrencySets.jitterInMs,
        },
        processMarkedRuns: {
          ...workerCatalog.processMarkedRuns,
          cron:
            options.concurrencySweeper?.processMarkedSchedule ??
            workerCatalog.processMarkedRuns.cron,
          jitterInMs:
            options.concurrencySweeper?.processMarkedJitterInMs ??
            workerCatalog.processMarkedRuns.jitterInMs,
        },
      },
      concurrency: options.workerOptions?.concurrency,
      pollIntervalMs: options.workerOptions?.pollIntervalMs ?? 1000,
      immediatePollIntervalMs: options.workerOptions?.immediatePollIntervalMs ?? 100,
      shutdownTimeoutMs: options.workerOptions?.shutdownTimeoutMs ?? 10_000,
      logger: new Logger("RunQueueWorker", options.logLevel ?? "info"),
      jobs: {
        processQueueForWorkerQueue: async (job) => {
          await this._scriptMetrics.withPath("job", () =>
            this.#processQueueForWorkerQueue(job.payload.queueKey, job.payload.environmentId)
          );
        },
        scanConcurrencySets: async (job) => {
          await this._scriptMetrics.withPath("concurrency_sweeper", () =>
            this.scanConcurrencySets()
          );
        },
        processMarkedRuns: async (job) => {
          await this._scriptMetrics.withPath("concurrency_sweeper", () => this.processMarkedRuns());
        },
      },
    });

    if (!options.workerOptions?.disabled) {
      this.worker.start();
    }

    this.#setupSubscriber();
    this.#setupLuaLogSubscriber();
    this.#startMasterQueueConsumers();
    this.#startTtlConsumers();
    this.#registerCommands(false);
    if (this.gatePark) this.#registerCommands(true);
    this._scriptMetrics.instrument(this.redis);
  }

  get name() {
    return this.options.name;
  }

  get tracer() {
    return this.options.tracer;
  }

  get meter() {
    return this._meter;
  }

  public async registerObservableWorkerQueue(workerQueue: string) {
    this._observableWorkerQueues.add(workerQueue);
  }

  /**
   * Replaces the full set of worker queues observed by the `runqueue.workerQueue.length`
   * gauge. Used by a periodic observer that derives the set from the current worker
   * groups, so the observed set stays correct (and prunes queues that no longer exist)
   * independent of dequeue activity.
   */
  public setObservableWorkerQueues(workerQueues: string[]) {
    this._observableWorkerQueues = new Set(workerQueues);
  }

  async #updateWorkerQueueLength(observableResult: ObservableResult<Attributes>) {
    const workerQueues = [...this._observableWorkerQueues];
    if (workerQueues.length === 0) {
      return;
    }

    const pipeline = this.redis.pipeline();
    for (const workerQueue of workerQueues) {
      pipeline.llen(this.keys.workerQueueKey(workerQueue));
    }
    const results = await pipeline.exec();
    for (const [index, workerQueue] of workerQueues.entries()) {
      const result = results?.[index];
      if (!result) {
        continue;
      }
      const [error, workerQueueLength] = result;
      if (error) {
        throw error;
      }
      if (typeof workerQueueLength === "number") {
        observableResult.observe(workerQueueLength, {
          [SemanticAttributes.WORKER_QUEUE]: workerQueue,
        });
      }
    }
  }

  async #updateMasterQueueLength(observableResult: ObservableResult<Attributes>) {
    for (let shard = 0; shard < this.shardCount; shard++) {
      const masterQueueKey = this.keys.masterQueueKeyForShard(shard);
      const masterQueueLength = await this.redis.zcard(masterQueueKey);

      observableResult.observe(masterQueueLength, {
        [SemanticAttributes.MASTER_QUEUE_SHARD]: shard.toString(),
      });
    }
  }

  public async updateQueueConcurrencyLimits(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrency: number
  ) {
    // Every worker registration re-sets each queue's limit, and only a raise can admit queued
    // runs, so only a raise wakes the queue. The old limit is read separately so a client that
    // can write but not read still saves the limit; an unreadable old limit wakes the queue.
    const key = this.keys.queueConcurrencyLimitKey(env, queue);
    if (!this.#slotWakeups()) {
      return this.redis.set(key, concurrency);
    }
    const previous = await this.#readPreviousLimit(key);
    const result = await this.redis.set(key, concurrency);
    if (previous === undefined || isLimitRaise(previous, concurrency)) {
      await this.#scheduleQueueAfterLimitChange(env, queue);
    }
    return result;
  }

  public async removeQueueConcurrencyLimits(env: MinimalAuthenticatedEnvironment, queue: string) {
    // Removing a limit lifts it to unlimited, so it wakes the queue only if a limit was set.
    const key = this.keys.queueConcurrencyLimitKey(env, queue);
    if (!this.#slotWakeups()) {
      return this.redis.del(key);
    }
    const previous = await this.#readPreviousLimit(key);
    const result = await this.redis.del(key);
    if (previous !== null) {
      await this.#scheduleQueueAfterLimitChange(env, queue);
    }
    return result;
  }

  /** The stored limit before a change: null when none is set, undefined when it can't be read. */
  async #readPreviousLimit(key: string): Promise<string | null | undefined> {
    try {
      return await this.redis.get(key);
    } catch (error) {
      this.logger.warn("Failed to read a limit before changing it", {
        key,
        error,
        service: this.name,
      });
      return undefined;
    }
  }

  // A raised or removed limit can admit queued runs while the master-queue consumer
  // has the queue in cooloff. Wake the base queue and its concurrency-key sub-queues: the
  // limit covers both, and the processing job reaches sub-queues only through the CK wildcard.
  // A sub-queue refused at its limit is pushed CK_SUBQUEUE_RETRY_MS into the future, so the
  // CK wake waits that out or it finds nothing due. Keys held by gate parking are not woken here.
  // The limit is already written, so a failed wake is logged, not thrown; the sweep fills
  // the slot after cooloff.
  async #scheduleQueueAfterLimitChange(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    options: { baseQueue: boolean } = { baseQueue: true }
  ) {
    const debounceMs = this.options.processWorkerQueueDebounceMs ?? 500;
    const ckWildcard = this.keys.queueKey(env, queue, "*");
    // The delayed CK wake has its own id: enqueueOnce keeps the first job for an id, so sharing
    // one with the ack, nack and release wakes (immediate or delayed) would let either swallow
    // the other.
    const wakes = [
      {
        id: `${ckWildcard}:after-limit-change`,
        queueKey: ckWildcard,
        delayMs: Math.max(debounceMs, CK_SUBQUEUE_RETRY_MS + 100),
      },
    ];
    if (options.baseQueue) {
      const baseQueueKey = this.keys.queueKey(env, queue);
      wakes.unshift({ id: baseQueueKey, queueKey: baseQueueKey, delayMs: debounceMs });
    }

    for (const { id, queueKey, delayMs } of wakes) {
      try {
        await this.worker.enqueueOnce({
          id,
          job: "processQueueForWorkerQueue",
          payload: {
            queueKey,
            environmentId: env.id,
          },
          availableAt: new Date(Date.now() + delayMs),
        });
      } catch (error) {
        this.logger.warn("Failed to schedule queue processing after a limit change", {
          queueKey,
          error,
          service: this.name,
        });
      }
    }
  }

  public async getQueueConcurrencyLimit(env: MinimalAuthenticatedEnvironment, queue: string) {
    const result = await this.redis.get(this.keys.queueConcurrencyLimitKey(env, queue));

    return result ? Number(result) : undefined;
  }

  /**
   * Sets a temporary per-key override of a queue's perKey for one concurrency-key value.
   * The key expires after `ttlSeconds`; nothing else refreshes or removes it, so a
   * forgotten override cannot outlive its TTL.
   */
  public async updateQueueConcurrencyKeyLimit(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string,
    concurrency: number,
    ttlSeconds: number
  ) {
    const key = this.keys.queueConcurrencyKeyLimitKey(env, queue, concurrencyKey);
    if (!this.#slotWakeups()) {
      return this.redis.set(key, concurrency, "EX", ttlSeconds);
    }
    const previous = await this.#readPreviousLimit(key);
    const result = await this.redis.set(key, concurrency, "EX", ttlSeconds);
    // A new or raised override can admit runs on that key's sub-queue; only sub-queues are
    // affected. Without a previous override the key followed the queue's limit, which this
    // doesn't read, so a new override always wakes it, as does an unreadable one.
    if (previous === null || previous === undefined || isLimitRaise(previous, concurrency)) {
      await this.#scheduleQueueAfterLimitChange(env, queue, { baseQueue: false });
    }
    return result;
  }

  public async removeQueueConcurrencyKeyLimit(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string
  ) {
    return this.redis.del(this.keys.queueConcurrencyKeyLimitKey(env, queue, concurrencyKey));
  }

  public async getQueueConcurrencyKeyLimit(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string
  ): Promise<{ concurrency: number; expiresAt: Date | null } | undefined> {
    if (!this.options.concurrencyKeyLimitsEnabled) return undefined;
    const key = this.keys.queueConcurrencyKeyLimitKey(env, queue, concurrencyKey);
    const res = await this.redis.pipeline().get(key).pttl(key).exec();
    const raw = res?.[0] && !res[0][0] ? res[0][1] : null;
    if (raw == null) return undefined;
    const pttl = res?.[1] && !res[1][0] ? Number(res[1][1]) : -1;
    return {
      concurrency: Number(raw),
      expiresAt: pttl > 0 ? new Date(Date.now() + pttl) : null,
    };
  }

  public async updateQueueTotalConcurrencyLimits(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    totalConcurrency: number
  ) {
    return this.redis.set(this.keys.queueTotalConcurrencyLimitKey(env, queue), totalConcurrency);
  }

  public async removeQueueTotalConcurrencyLimits(
    env: MinimalAuthenticatedEnvironment,
    queue: string
  ) {
    return this.redis.del(this.keys.queueTotalConcurrencyLimitKey(env, queue));
  }

  public async getQueueTotalConcurrencyLimit(env: MinimalAuthenticatedEnvironment, queue: string) {
    const result = await this.redis.get(this.keys.queueTotalConcurrencyLimitKey(env, queue));

    return result ? Number(result) : undefined;
  }

  /**
   * Total in-flight runs on a queue, keyed and keyless together (the
   * groupConcurrency SET cardinality). Admits only populate the set while
   * totalConcurrencyEnabled is on. After the flag is turned off the set drains
   * to zero through the release-side mirrors, so a nonzero read reflects real
   * runs admitted while it was on, never stale state.
   */
  public async totalConcurrencyOfQueue(env: MinimalAuthenticatedEnvironment, queue: string) {
    return this.redis.scard(this.keys.queueGroupConcurrencyKey(env, queue));
  }

  /**
   * Runs that are queued and must clear this gate queue to execute (the per-gate
   * queued counter): incremented per gate on enqueue and decremented on admit and
   * on every queued-removal path, floored at zero. Reads refresh the counter's
   * TTL, so a gate anyone observes (dashboard, API) never expires while idle —
   * e.g. a paused limit with a stalled backlog keeps its count over a quiet
   * weekend; only gates nobody touches or reads for a day re-anchor.
   */
  public async gateQueuedCountOfQueue(env: MinimalAuthenticatedEnvironment, queue: string) {
    const counts = await this.gateQueuedCountOfQueues(env, [queue]);
    return counts[queue] ?? 0;
  }

  /** Batch variant: one pipeline of GETs, each with a TTL refresh. */
  public async gateQueuedCountOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    const pipeline = this.redis.pipeline();
    queues.forEach((queue) => {
      const key = this.keys.gateQueuedCounterKey(env, queue);
      pipeline.get(key);
      pipeline.expire(key, GATE_QUEUED_COUNTER_TTL_SECONDS, "XX");
    });

    const results = await pipeline.exec();

    return queues.reduce(
      (acc, queue, index) => {
        const value = results?.[index * 2]?.[1];
        const parsed = typeof value === "string" ? Number(value) : 0;
        acc[queue] = Number.isFinite(parsed) ? Math.max(parsed, 0) : 0;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  /** Batch variant of totalConcurrencyOfQueue: one pipeline of group SCARDs. */
  public async totalConcurrencyOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    const pipeline = this.redis.pipeline();
    queues.forEach((queue) => {
      pipeline.scard(this.keys.queueGroupConcurrencyKey(env, queue));
    });

    const results = await pipeline.exec();

    return queues.reduce(
      (acc, queue, index) => {
        const value = results?.[index]?.[1];
        acc[queue] = typeof value === "number" ? value : 0;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  /** Batch read of the RAW stored total concurrency limits (undefined = no cap). */
  public async totalConcurrencyLimitsOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number | undefined>> {
    const keys = queues.map((queue) => this.keys.queueTotalConcurrencyLimitKey(env, queue));
    const values = keys.length > 0 ? await this.redis.mget(...keys) : [];

    return queues.reduce(
      (acc, queue, index) => {
        const value = values[index];
        acc[queue] = value != null ? Number(value) : undefined;
        return acc;
      },
      {} as Record<string, number | undefined>
    );
  }

  public async updateEnvConcurrencyLimits(env: MinimalAuthenticatedEnvironment) {
    await this.#callUpdateEnvironmentConcurrencyLimits({
      envConcurrencyLimitKey: this.keys.envConcurrencyLimitKey(env),
      envConcurrencyLimit: env.maximumConcurrencyLimit,
      envConcurrencyLimitBurstFactorKey: this.keys.envConcurrencyLimitBurstFactorKey(env),
      envConcurrencyLimitBurstFactor: env.concurrencyLimitBurstFactor.toString(),
    });
  }

  public async getEnvConcurrencyLimit(env: MinimalAuthenticatedEnvironment) {
    const result = await this.redis.get(this.keys.envConcurrencyLimitKey(env));

    return result ? Number(result) : this.options.defaultEnvConcurrency;
  }

  public async getEnvConcurrencyLimitWithBurstFactor(env: MinimalAuthenticatedEnvironment) {
    const result = await this.redis.get(this.keys.envConcurrencyLimitBurstFactorKey(env));

    const burstFactor = result
      ? Number(result)
      : (this.options.defaultEnvConcurrencyBurstFactor ?? 1);

    const limit = await this.getEnvConcurrencyLimit(env);

    return Math.floor(limit * burstFactor);
  }

  public async getEnvConcurrencyBurstFactor(env: MinimalAuthenticatedEnvironment) {
    const result = await this.redis.get(this.keys.envConcurrencyLimitBurstFactorKey(env));

    const burstFactor = result
      ? Number(result)
      : (this.options.defaultEnvConcurrencyBurstFactor ?? 1);

    return burstFactor;
  }

  public async getCurrentConcurrencyOfEnvironment(env: MinimalAuthenticatedEnvironment) {
    return this.redis.smembers(this.keys.envCurrentConcurrencyKey(env));
  }

  public async getCurrentConcurrencyOfQueue(env: MinimalAuthenticatedEnvironment, queue: string) {
    return this.redis.smembers(this.keys.queueCurrentConcurrencyKey(env, queue));
  }

  public async lengthOfQueue(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ) {
    // Per-variant length when caller specifies a concurrency key
    if (concurrencyKey) {
      return this.redis.zcard(this.keys.queueKey(env, queue, concurrencyKey));
    }

    // Aggregate base-queue length = ZCARD(base) + GET(lengthCounter).
    // The counter is non-existent for queues that have never had a CK enqueue —
    // in that case it returns null which we treat as 0 and the base ZCARD is
    // the whole truth.
    const baseKey = this.keys.queueKey(env, queue);
    const lengthCounterKey = this.keys.queueLengthCounterKey(env, queue);

    const pipeline = this.redis.pipeline();
    pipeline.zcard(baseKey);
    pipeline.get(lengthCounterKey);
    const results = await pipeline.exec();

    if (!results) {
      return 0;
    }
    const [baseErr, baseVal] = results[0];
    const [ctrErr, ctrVal] = results[1];
    const baseCount = baseErr || baseVal == null ? 0 : (baseVal as number);
    const ctrCount = ctrErr || ctrVal == null ? 0 : Number(ctrVal);
    return baseCount + ctrCount;
  }

  public async lengthOfQueueAvailableMessages(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    currentTime: Date = new Date(),
    concurrencyKey?: string
  ) {
    return this.redis.zcount(
      this.keys.queueKey(env, queue, concurrencyKey),
      "-inf",
      String(currentTime.getTime())
    );
  }

  /**
   * Live per-concurrency-key breakdown of a queue's backlog, most-starved first.
   * Reads the ckIndex zset (members = CK subqueue names, scores = oldest-message
   * timestamps), so only keys with queued work appear; running-only keys do not.
   */
  public async concurrencyKeyBreakdown(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    options?: { limit?: number }
  ): Promise<{
    totalBackloggedKeys: number;
    keys: Array<{
      concurrencyKey: string;
      queued: number;
      running: number;
      oldestEnqueuedAt: number;
    }>;
  }> {
    const limit = options?.limit ?? 50;
    const ckIndexKey = this.keys.ckIndexKeyFromQueue(this.keys.queueKey(env, queue));

    const indexPipeline = this.redis.pipeline();
    indexPipeline.zcard(ckIndexKey);
    indexPipeline.zrange(ckIndexKey, 0, limit - 1, "WITHSCORES");
    const indexResults = await indexPipeline.exec();
    if (!indexResults) return { totalBackloggedKeys: 0, keys: [] };

    const [totalErr, totalVal] = indexResults[0];
    const [rangeErr, rangeVal] = indexResults[1];
    const totalBackloggedKeys = totalErr || totalVal == null ? 0 : (totalVal as number);
    const flat = rangeErr || rangeVal == null ? [] : (rangeVal as string[]);

    const members: Array<{ member: string; score: number }> = [];
    for (let i = 0; i < flat.length; i += 2) {
      members.push({ member: flat[i], score: Number(flat[i + 1]) });
    }
    if (members.length === 0) return { totalBackloggedKeys, keys: [] };

    const statsPipeline = this.redis.pipeline();
    for (const { member } of members) {
      statsPipeline.zcard(member);
      statsPipeline.scard(this.keys.queueCurrentConcurrencyKeyFromQueue(member));
    }
    const stats = await statsPipeline.exec();

    const keys = members.map(({ member, score }, i) => {
      const queuedResult = stats?.[i * 2];
      const runningResult = stats?.[i * 2 + 1];
      return {
        concurrencyKey: this.#concurrencyKeyFromQueue(member) ?? "",
        queued: queuedResult && !queuedResult[0] ? ((queuedResult[1] as number) ?? 0) : 0,
        running: runningResult && !runningResult[0] ? ((runningResult[1] as number) ?? 0) : 0,
        oldestEnqueuedAt: score,
      };
    });

    return { totalBackloggedKeys, keys };
  }

  /**
   * Live "now" stats for a specific set of concurrency keys — the current page of the paginated
   * per-key table. Unlike concurrencyKeyBreakdown (which reads the top of the ckIndex), this
   * targets exactly the given keys, so the table can enrich its ClickHouse-ranked page without
   * scanning the whole index: O(keys) via one pipeline, independent of total key cardinality.
   * Keys with no live backlog come back as zeros with a null oldest-enqueue time.
   */
  public async concurrencyKeyLiveStats(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKeys: string[]
  ): Promise<
    Map<
      string,
      {
        queued: number;
        running: number;
        oldestEnqueuedAt: number | null;
        /** The key's per-key override, when one is in force (null when the feature is off). */
        limit: number | null;
        limitExpiresAt: Date | null;
      }
    >
  > {
    const result = new Map<
      string,
      {
        queued: number;
        running: number;
        oldestEnqueuedAt: number | null;
        limit: number | null;
        limitExpiresAt: Date | null;
      }
    >();
    if (concurrencyKeys.length === 0) return result;

    const ckIndexKey = this.keys.ckIndexKeyFromQueue(this.keys.queueKey(env, queue));

    // The override reads are skipped entirely while the feature is off: nothing enforces them.
    const readOverrides = this.options.concurrencyKeyLimitsEnabled === true;
    const stride = readOverrides ? 5 : 3;
    const pipeline = this.redis.pipeline();
    // An override is only in force while the queue declares a perKey, so the base is read once
    // and a missing one blanks every key's override, matching admission.
    if (readOverrides) {
      pipeline.get(this.keys.queueConcurrencyLimitKey(env, queue));
    }
    for (const concurrencyKey of concurrencyKeys) {
      const member = this.keys.queueKey(env, queue, concurrencyKey);
      pipeline.zcard(member); // queued in this key's subqueue
      pipeline.scard(this.keys.queueCurrentConcurrencyKeyFromQueue(member)); // running
      pipeline.zscore(ckIndexKey, member); // oldest-enqueued score (null once the key drains)
      if (readOverrides) {
        const limitKey = this.keys.queueConcurrencyKeyLimitKey(env, queue, concurrencyKey);
        pipeline.get(limitKey); // per-key override
        pipeline.pttl(limitKey); // its remaining life
      }
    }
    const res = await pipeline.exec();
    if (!res) return result;

    const offset = readOverrides ? 1 : 0;
    const baseResult = readOverrides ? res[0] : undefined;
    const baseDeclared = baseResult !== undefined && !baseResult[0] && baseResult[1] != null;

    concurrencyKeys.forEach((concurrencyKey, i) => {
      const queuedResult = res[offset + i * stride];
      const runningResult = res[offset + i * stride + 1];
      const scoreResult = res[offset + i * stride + 2];
      const limitResult = readOverrides && baseDeclared ? res[offset + i * stride + 3] : undefined;
      const pttlResult = readOverrides && baseDeclared ? res[offset + i * stride + 4] : undefined;
      const queued = queuedResult && !queuedResult[0] ? ((queuedResult[1] as number) ?? 0) : 0;
      const running = runningResult && !runningResult[0] ? ((runningResult[1] as number) ?? 0) : 0;
      const rawScore = scoreResult && !scoreResult[0] ? scoreResult[1] : null;
      const oldestEnqueuedAt = rawScore != null ? Number(rawScore) : null;
      const rawLimit = limitResult && !limitResult[0] ? limitResult[1] : null;
      const limit = rawLimit != null ? Number(rawLimit) : null;
      const pttl = pttlResult && !pttlResult[0] ? Number(pttlResult[1]) : -1;
      const limitExpiresAt = limit !== null && pttl > 0 ? new Date(Date.now() + pttl) : null;
      result.set(concurrencyKey, { queued, running, oldestEnqueuedAt, limit, limitExpiresAt });
    });

    return result;
  }

  public async lengthOfEnvQueue(env: MinimalAuthenticatedEnvironment) {
    return this.redis.zcard(this.keys.envQueueKey(env));
  }

  public async lengthOfDeadLetterQueue(env: MinimalAuthenticatedEnvironment) {
    return this.redis.zcard(this.keys.deadLetterQueueKey(env));
  }

  public async messageInDeadLetterQueue(env: MinimalAuthenticatedEnvironment, messageId: string) {
    const result = await this.redis.zscore(this.keys.deadLetterQueueKey(env), messageId);
    return !!result;
  }

  public async redriveMessage(env: MinimalAuthenticatedEnvironment, messageId: string) {
    const subscriberCount = await this.redis.publish(
      this.#redriveChannel,
      JSON.stringify({
        runId: messageId,
        orgId: env.organization.id,
        envId: env.id,
        projectId: env.project.id,
      })
    );

    if (subscriberCount === 0) {
      this.logger.error(
        "redriveMessage: no subscribers on the redrive channel, message remains in the dead letter queue",
        {
          channel: this.#redriveChannel,
          messageId,
          orgId: env.organization.id,
          envId: env.id,
          projectId: env.project.id,
        }
      );
    }
  }

  public async oldestMessageInQueue(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ) {
    // Get the "score" of the sorted set to get the oldest message score
    const result = await this.redis.zrange(
      this.keys.queueKey(env, queue, concurrencyKey),
      0,
      0,
      "WITHSCORES"
    );

    if (result.length === 0) {
      return;
    }

    const score = Number(result[1]);

    return score;
  }

  public async currentConcurrencyOfQueue(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ) {
    return this.redis.scard(this.keys.queueCurrentConcurrencyKey(env, queue, concurrencyKey));
  }

  public async currentDequeuedOfQueue(
    env: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ) {
    return this.redis.scard(this.keys.queueCurrentDequeuedKey(env, queue, concurrencyKey));
  }

  public async currentConcurrencyOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    // For each queue, SCARD(base:currentDequeued) + GET(runningCounter). Missing
    // counter is treated as 0 so non-CK queues just see the base SCARD.
    const pipeline = this.redis.pipeline();
    queues.forEach((queue) => {
      pipeline.scard(this.keys.queueCurrentDequeuedKey(env, queue));
      pipeline.get(this.keys.queueRunningCounterKey(env, queue));
    });

    const results = await pipeline.exec();

    const empty = (): Record<string, number> =>
      queues.reduce(
        (acc, queue) => {
          acc[queue] = 0;
          return acc;
        },
        {} as Record<string, number>
      );

    if (!results) return empty();

    return queues.reduce(
      (acc, queue, index) => {
        const [baseErr, baseVal] = results[index * 2];
        const [ctrErr, ctrVal] = results[index * 2 + 1];
        const baseCount = baseErr || baseVal == null ? 0 : (baseVal as number);
        const ctrCount = ctrErr || ctrVal == null ? 0 : Number(ctrVal);
        acc[queue] = baseCount + ctrCount;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  /**
   * Runs handed off from each queue and not yet finished, including ones a worker hasn't
   * picked up yet. Keyed runs are only counted when the group set is maintained
   * (total concurrency limits enabled).
   */
  public async inFlightCountOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    const pipeline = this.redis.pipeline();
    queues.forEach((queue) => {
      pipeline.scard(this.keys.queueCurrentConcurrencyKey(env, queue));
      pipeline.scard(this.keys.queueGroupConcurrencyKey(env, queue));
    });

    const results = await pipeline.exec();

    return queues.reduce(
      (acc, queue, index) => {
        const base = results?.[index * 2]?.[1];
        const group = results?.[index * 2 + 1]?.[1];
        acc[queue] = Math.max(
          typeof base === "number" ? base : 0,
          typeof group === "number" ? group : 0
        );
        return acc;
      },
      {} as Record<string, number>
    );
  }

  public async lengthOfQueues(
    env: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    // For each queue, ZCARD(base) + GET(lengthCounter). Missing counter is
    // treated as 0 so non-CK queues just see the base ZCARD.
    const pipeline = this.redis.pipeline();
    queues.forEach((queue) => {
      pipeline.zcard(this.keys.queueKey(env, queue));
      pipeline.get(this.keys.queueLengthCounterKey(env, queue));
    });

    const results = await pipeline.exec();

    const empty = (): Record<string, number> =>
      queues.reduce(
        (acc, queue) => {
          acc[queue] = 0;
          return acc;
        },
        {} as Record<string, number>
      );

    if (!results) return empty();

    return queues.reduce(
      (acc, queue, index) => {
        const [baseErr, baseVal] = results[index * 2];
        const [ctrErr, ctrVal] = results[index * 2 + 1];
        const baseCount = baseErr || baseVal == null ? 0 : (baseVal as number);
        const ctrCount = ctrErr || ctrVal == null ? 0 : Number(ctrVal);
        acc[queue] = baseCount + ctrCount;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  /**
   * Get the current concurrency of the environment
   * @param env - The environment to get the current concurrency of
   * @returns The current concurrency of the environment
   */
  public async currentConcurrencyOfEnvironment(env: MinimalAuthenticatedEnvironment) {
    // We are now using the envCurrentDequeuedKey to track the current "displayed" concurrency of the environment
    // Operationally, we use the envCurrentConcurrencyKey to track the actual concurrency of the environment
    // The currentDequeuedKey is incremented when a message is dequeued from the worker queue,
    // wherease the currentConcurrencyKey is incremented when a message is dequeued from the message queue and put into the worker queue
    return this.redis.scard(this.keys.envCurrentDequeuedKey(env));
  }

  /**
   * Get the operational current concurrency of the environment
   * @param env - The environment to get the current concurrency of
   * @returns The current concurrency of the environment
   */
  public async operationalCurrentConcurrencyOfEnvironment(env: MinimalAuthenticatedEnvironment) {
    return this.redis.scard(this.keys.envCurrentConcurrencyKey(env));
  }

  public async messageExists({ orgId, messageId }: RunQueueMessageRef) {
    return this.redis.exists(this.keys.messageKey(orgId, messageId));
  }

  /** Whether a nack of this message would use up its dequeue attempts and dead-letter it. */
  public isLastDequeueAttempt(message: OutputPayload): boolean {
    const maxAttempts = this.retryOptions.maxAttempts ?? defaultRetrySettings.maxAttempts;
    return message.attempt + 1 >= maxAttempts;
  }

  /**
   * Counts a run failed for using up its dequeue attempts as dead-lettered in the queue metrics,
   * for a caller that fails the run without moving it to the dead letter queue.
   */
  public recordDequeueAttemptsExhausted(message: OutputPayload): void {
    this.#emitQueueMetric(message.queue, { op: "dlq", q: message.queue });
  }

  public async readMessage({ orgId, environmentId, messageId }: RunQueueMessageRef) {
    const message = await this.readMessageFromKey(this.keys.messageKey(orgId, messageId));

    // Nothing routes on the environment id yet. A caller that passes the wrong one would read the
    // wrong partition once something does, so report it now.
    if (message && message.environmentId !== environmentId) {
      this.logger.warn(`[${this.name}] per-run call passed a different environment id`, {
        orgId,
        messageId,
        environmentId,
        messageEnvironmentId: message.environmentId,
        service: this.name,
      });
    }

    return message;
  }

  public async readMessageFromKey(messageKey: string) {
    return this.#trace(
      "readMessageFromKey",
      async (span) => {
        const rawMessage = await this.redis.get(messageKey);

        if (!rawMessage) {
          return;
        }

        const [error, message] = parseRawMessage(rawMessage);

        if (error) {
          this.logger.error(`[${this.name}] Failed to parse message`, {
            messageKey,
            error,
            service: this.name,
            message: message ?? rawMessage,
          });
        }

        if (message) {
          span.setAttributes({
            [SemanticAttributes.QUEUE]: message.queue,
            [SemanticAttributes.RUN_ID]: message.runId,
            [SemanticAttributes.CONCURRENCY_KEY]: message.concurrencyKey,
            [SemanticAttributes.WORKER_QUEUE]: this.#getWorkerQueueFromMessage(message),
          });
        }

        return message;
      },
      {
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "receive",
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
        },
      }
    );
  }

  /**
   * Enqueue a run message for execution.
   *
   * The Lua script atomically decides between two paths:
   *
   * **Fast path** (when `enableFastPath` is true and conditions are met):
   * Skips the queue sorted set and pushes directly to the worker queue (Redis list).
   * This eliminates the ~500ms debounce delay from the processQueueForWorkerQueue job.
   * Conditions: no available messages in the queue, env concurrency available, queue concurrency available.
   *
   * **Slow path** (default, or when fast-path conditions aren't met):
   * Adds to the queue sorted set, then a debounced processQueueForWorkerQueue job moves it
   * to the worker queue after checking concurrency limits.
   *
   * Both paths are atomic within their respective Lua scripts. The fast path claims concurrency
   * slots (SADD to currentConcurrency sets) identically to how the dequeue Lua does, so
   * ack/nack/release operations work the same regardless of which path was taken.
   *
   * @param enableFastPath - Gated per WorkerInstanceGroup. Dev environments always true.
   *   Production regions opt in via the `enableFastPath` flag on WorkerInstanceGroup.
   */
  public async enqueueMessage({
    env,
    message,
    workerQueue,
    skipDequeueProcessing = false,
    enableFastPath = false,
  }: {
    env: MinimalAuthenticatedEnvironment;
    message: InputPayload;
    workerQueue: string;
    skipDequeueProcessing?: boolean;
    /** When true, the Lua script may push directly to the worker queue if concurrency is available. */
    enableFastPath?: boolean;
  }) {
    return await this.#trace(
      "enqueueMessage",
      async (span) => {
        const { runId, concurrencyKey } = message;

        const queueKey = this.keys.queueKey(env, message.queue, concurrencyKey);

        // For CK queues, use wildcard dedup so all CKs share one worker queue processing job
        const dedupQueueKey = concurrencyKey ? this.keys.toCkWildcard(queueKey) : queueKey;

        propagation.inject(context.active(), message);

        span.setAttributes({
          [SemanticAttributes.QUEUE]: queueKey,
          [SemanticAttributes.RUN_ID]: runId,
          [SemanticAttributes.CONCURRENCY_KEY]: concurrencyKey,
          [SemanticAttributes.WORKER_QUEUE]: workerQueue,
        });

        const messagePayload: OutputPayloadV2 = {
          ...message,
          version: "2",
          queue: queueKey,
          workerQueue,
          attempt: 0,
        };

        // Pass TTL info to enqueue so it can be added atomically
        const ttlInfo =
          message.ttlExpiresAt && this.options.ttlSystem
            ? {
                ttlExpiresAt: message.ttlExpiresAt,
                ttlQueueKey: this.keys.ttlQueueKeyForShard(this.#getTtlShardForQueue(queueKey)),
                ttlMember: `${queueKey}|${message.runId}|${message.orgId}`,
              }
            : undefined;

        // Enqueue the message. The Lua script atomically decides whether to fast-path
        // (push directly to worker queue) or slow-path (add to queue sorted set).
        const fastPathTaken = await this.#callEnqueueMessage(
          messagePayload,
          ttlInfo,
          enableFastPath
        );

        span.setAttribute("fastPath", fastPathTaken);

        if (fastPathTaken && this._scriptMetrics.enabled) {
          // The enqueue script pushed the run straight to its worker queue.
          this._scriptMetrics.recordDequeueWait([{ message: messagePayload }]);
        }

        this.#emitQueueMetric(queueKey, { op: "enqueue", q: queueKey });

        if (!fastPathTaken && !skipDequeueProcessing) {
          // Slow path: schedule the dequeue job to move the message from queue to worker queue
          await this.worker.enqueueOnce({
            id: dedupQueueKey, // dedupe by environment and base queue (CK wildcard for CK queues)
            job: "processQueueForWorkerQueue",
            payload: {
              queueKey: dedupQueueKey,
              environmentId: env.id,
            },
            // Add a small delay to dedupe messages so at most one of these will processed,
            // every 500ms per queue, concurrency key, and environment
            availableAt: new Date(Date.now() + (this.options.processWorkerQueueDebounceMs ?? 500)), // 500ms from now
          });
        }
      },
      {
        kind: SpanKind.PRODUCER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "publish",
          [SEMATTRS_MESSAGE_ID]: message.runId,
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
          ...attributesFromAuthenticatedEnv(env),
        },
      }
    );
  }

  /**
   * Dequeue messages from the worker queue
   */
  public async dequeueMessageFromWorkerQueue(
    consumerId: string,
    workerQueue: string,
    options?: WorkerQueuePopOptions
  ): Promise<DequeuedWorkerQueueMessage | undefined> {
    return this.dequeueMessageFromWorkerQueues(
      consumerId,
      [{ queue: workerQueue, weight: 1 }],
      options
    );
  }

  public async dequeueMessageFromWorkerQueues(
    consumerId: string,
    workerQueues: WorkerQueueSelection[],
    options?: WorkerQueuePopOptions
  ): Promise<DequeuedWorkerQueueMessage | undefined> {
    return this.#trace(
      "dequeueMessageFromWorkerQueue",
      async (span) => {
        const dequeuedMessage = await this._scriptMetrics.withPath("worker_pop", () =>
          this.#callDequeueMessageFromWorkerQueues({
            workerQueues,
            blockingPop: options?.blockingPop ?? true,
            blockingPopTimeoutSeconds:
              options?.blockingPopTimeoutSeconds ??
              this.options.dequeueBlockingTimeoutSeconds ??
              10,
          })
        );

        if (!dequeuedMessage) {
          return;
        }

        span.setAttributes({
          [SemanticAttributes.WORKER_QUEUE]: dequeuedMessage.workerQueue,
          [SemanticAttributes.QUEUE]: dequeuedMessage.message.queue,
          [SemanticAttributes.RUN_ID]: dequeuedMessage.messageId,
          [SemanticAttributes.CONCURRENCY_KEY]: dequeuedMessage.message.concurrencyKey,
          ...flattenAttributes(dequeuedMessage.message, "message"),
        });

        const startedFields: Record<string, string | number> = {
          op: "started",
          q: dequeuedMessage.message.queue,
        };
        if (typeof dequeuedMessage.message.eligibleAtMs === "number") {
          startedFields.wait = Math.max(0, Date.now() - dequeuedMessage.message.eligibleAtMs);
        }
        this.#emitQueueMetric(dequeuedMessage.message.queue, startedFields);

        return dequeuedMessage;
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "receive",
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
          ...(workerQueues.length === 1
            ? { [SemanticAttributes.WORKER_QUEUE]: workerQueues[0]?.queue }
            : { [SemanticAttributes.WORKER_QUEUES]: workerQueues.map(({ queue }) => queue) }),
          [SemanticAttributes.CONSUMER_ID]: consumerId,
        },
      }
    );
  }

  /**
   * Acknowledge a message, which will:
   * - remove all data from the queue
   * - release all concurrency
   * This is done when the run is in a final state.
   * @param messageId
   */
  public async acknowledgeMessage(
    ref: RunQueueMessageRef,
    options?: { skipDequeueProcessing?: boolean; removeFromWorkerQueue?: boolean }
  ) {
    const { messageId } = ref;
    return this.#trace(
      "acknowledgeMessage",
      async (span) => {
        const message = await this.readMessage(ref);

        if (!message) {
          // Message not found, it may have already been acknowledged
          return;
        }

        span.setAttributes({
          [SemanticAttributes.QUEUE]: message.queue,
          [SemanticAttributes.ORG_ID]: message.orgId,
          [SemanticAttributes.RUN_ID]: messageId,
          [SemanticAttributes.CONCURRENCY_KEY]: message.concurrencyKey,
        });

        if (!options?.skipDequeueProcessing) {
          // For CK queues, use wildcard dedup so all CKs share one worker queue processing job
          const dedupQueueKey = message.concurrencyKey
            ? this.keys.toCkWildcard(message.queue)
            : message.queue;

          // This will move the message to the worker queue so it can be dequeued
          await this.worker.enqueueOnce({
            id: dedupQueueKey, // dedupe by environment and base queue
            job: "processQueueForWorkerQueue",
            payload: {
              queueKey: dedupQueueKey,
              environmentId: message.environmentId,
            },
            // Add a small delay to dedupe messages so at most one of these will processed,
            // every 500ms per queue, concurrency key, and environment
            availableAt: new Date(Date.now() + (this.options.processWorkerQueueDebounceMs ?? 500)), // 500ms from now
          });
        }

        await this.#callAcknowledgeMessage({
          message,
          removeFromWorkerQueue: options?.removeFromWorkerQueue,
          skipDequeueProcessing: options?.skipDequeueProcessing,
        });

        this.#emitQueueMetric(message.queue, { op: "ack", q: message.queue });
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "ack",
          [SEMATTRS_MESSAGE_ID]: messageId,
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
        },
      }
    );
  }

  /**
   * Negative acknowledge a message, which will requeue the message (with an optional future date).
    If you pass no date it will get reattempted with exponential backoff.

    The rewritten message drops ttlExpiresAt: TTL only applies to runs that have never been
    dequeued, and a nack is always post-dequeue (the run's TTL set entry was already removed
    at dequeue time). Carrying a lapsed ttlExpiresAt forward would make the next dequeue pass
    treat the requeued run as expired and drop it from the queue sorted sets, deferring to a
    TTL consumer that has no entry for it — orphaning the run.
   */
  public async nackMessage({
    orgId,
    environmentId,
    messageId,
    retryAt,
    incrementAttemptCount = true,
    resetAttemptCount = false,
    skipDequeueProcessing = false,
    workerQueue,
    restartWait = false,
  }: {
    orgId: string;
    environmentId: string;
    messageId: string;
    retryAt?: number;
    incrementAttemptCount?: boolean;
    /**
     * Zero the message's attempt counter instead of incrementing it. The counter is the budget
     * for dequeues that never reach execution; a caller that knows an attempt did execute passes
     * this so an ordinary task retry cannot exhaust it and dead-letter the run.
     */
    resetAttemptCount?: boolean;
    skipDequeueProcessing?: boolean;
    /** Fresh attempts override the destination; omit for checkpoint redelivery. */
    workerQueue?: string;
    /**
     * Count the run's queue wait from this requeue, not from when it was first queued. For a run
     * requeued after being lost, so the time it was lost isn't reported as queue wait.
     */
    restartWait?: boolean;
  }) {
    return this.#trace(
      "nackMessage",
      async (span) => {
        const maxAttempts = this.retryOptions.maxAttempts ?? defaultRetrySettings.maxAttempts;

        const message = await this.readMessage({ orgId, environmentId, messageId });
        if (!message) {
          this.logger.log(`[${this.name}].nackMessage() message not found`, {
            orgId,
            messageId,
            maxAttempts,
            retryAt,
            service: this.name,
          });
          return;
        }

        if (workerQueue !== undefined && message.version === "2") {
          message.workerQueue = workerQueue;
        }

        span.setAttributes({
          [SemanticAttributes.QUEUE]: message.queue,
          [SemanticAttributes.RUN_ID]: messageId,
          [SemanticAttributes.CONCURRENCY_KEY]: message.concurrencyKey,
          [SemanticAttributes.WORKER_QUEUE]: this.#getWorkerQueueFromMessage(message),
        });

        // With slot wake-ups on, a failed wake must not stop the nack or the dead-letter move (the
        // run has already left its worker queue), so it is logged; the sweep fills the slot after
        // cooloff. Off, a failure throws before the requeue, as before.
        const scheduleQueueProcessing = async (catchFailure: boolean) => {
          if (skipDequeueProcessing) return;
          // For CK queues, use wildcard dedup so all CKs share one worker queue processing job
          const dedupQueueKey = message.concurrencyKey
            ? this.keys.toCkWildcard(message.queue)
            : message.queue;

          try {
            // This will move the message to the worker queue so it can be dequeued
            await this.worker.enqueueOnce({
              id: dedupQueueKey, // dedupe by environment and base queue
              job: "processQueueForWorkerQueue",
              payload: {
                queueKey: dedupQueueKey,
                environmentId: message.environmentId,
              },
              // Add a small delay to dedupe messages so at most one of these will processed,
              // every 500ms per queue, concurrency key, and environment
              availableAt: new Date(
                Date.now() + (this.options.processWorkerQueueDebounceMs ?? 500)
              ), // 500ms from now
            });
          } catch (error) {
            if (!catchFailure) throw error;
            this.logger.warn("nackMessage failed to schedule queue processing", {
              queue: message.queue,
              error,
              service: this.name,
            });
          }
        };

        // With slot wake-ups on, wake before the dead-letter return too: a DLQ'd run frees its
        // slot. Off, only a requeued run wakes the queue, as before.
        const wakeOnDeadLetter = this.#slotWakeups();
        if (wakeOnDeadLetter) {
          await scheduleQueueProcessing(true);
        }

        if (resetAttemptCount) {
          message.attempt = 0;
        } else if (incrementAttemptCount) {
          const lastAttempt = this.isLastDequeueAttempt(message);
          message.attempt = message.attempt + 1;
          if (lastAttempt) {
            await this.#callMoveToDeadLetterQueue({ message, skipDequeueProcessing });
            this.#emitQueueMetric(message.queue, { op: "dlq", q: message.queue });
            return false;
          }
        }

        delete message.ttlExpiresAt;

        if (restartWait) {
          message.eligibleAtMs = retryAt ?? Date.now();
        }

        if (!wakeOnDeadLetter) {
          await scheduleQueueProcessing(false);
        }

        await this.#callNackMessage({ message, retryAt, skipDequeueProcessing });

        this.#emitQueueMetric(message.queue, { op: "nack", q: message.queue });

        return true;
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "nack",
          [SEMATTRS_MESSAGE_ID]: messageId,
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
        },
      }
    );
  }

  /**
   * Release all concurrency for a message, including environment and queue concurrency
   */
  public async releaseAllConcurrency(ref: RunQueueMessageRef) {
    const { messageId } = ref;
    return this.#trace(
      "releaseAllConcurrency",
      async (span) => {
        const message = await this.readMessage(ref);

        if (!message) {
          this.logger.log(`[${this.name}].releaseAllConcurrency() message not found`, {
            messageId,
            service: this.name,
          });
          return;
        }

        span.setAttributes({
          [SemanticAttributes.QUEUE]: message.queue,
          [SemanticAttributes.ORG_ID]: message.orgId,
          [SemanticAttributes.RUN_ID]: messageId,
          [SemanticAttributes.CONCURRENCY_KEY]: message.concurrencyKey,
        });

        // CK queues route through the Tracked variant so the base-queue
        // runningCounter stays in sync. Non-CK queues keep the original
        // release path — no counter to maintain.
        const released = message.concurrencyKey
          ? await this.#gateCommand("releaseConcurrencyTracked")(
              this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue),
              this.keys.envCurrentConcurrencyKeyFromQueue(message.queue),
              this.keys.queueCurrentDequeuedKeyFromQueue(message.queue),
              this.keys.envCurrentDequeuedKeyFromQueue(message.queue),
              this.keys.queueRunningCounterKeyFromQueue(message.queue),
              this.keys.ckIndexKeyFromQueue(message.queue),
              this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
              this.keys.messageKey(message.orgId, messageId),
              messageId,
              this.options.redis.keyPrefix ?? "",
              String(this.counterTtlSeconds)
            )
          : await this.#gateCommand("releaseConcurrency")(
              this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue),
              this.keys.envCurrentConcurrencyKeyFromQueue(message.queue),
              this.keys.queueCurrentDequeuedKeyFromQueue(message.queue),
              this.keys.envCurrentDequeuedKeyFromQueue(message.queue),
              this.keys.messageKey(message.orgId, messageId),
              this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
              messageId,
              this.options.redis.keyPrefix ?? ""
            );

        // The freed slot can admit a queued sibling now; without this it waits for the
        // master-queue consumer, which may have the queue in cooloff.
        const dedupQueueKey = message.concurrencyKey
          ? this.keys.toCkWildcard(message.queue)
          : message.queue;
        const debounceMs = this.options.processWorkerQueueDebounceMs ?? 500;
        if (!this.#slotWakeups()) {
          return released;
        }

        try {
          await this.worker.enqueueOnce({
            id: dedupQueueKey,
            job: "processQueueForWorkerQueue",
            payload: {
              queueKey: dedupQueueKey,
              environmentId: message.environmentId,
            },
            availableAt: new Date(Date.now() + debounceMs),
          });
          // The release doesn't reset the key's sub-queue score, so a key refused at its limit in
          // the last CK_SUBQUEUE_RETRY_MS is not due yet when the first wake runs. A second wake,
          // with its own id so neither dedupes the other, runs once that pushback has passed.
          if (message.concurrencyKey) {
            await this.worker.enqueueOnce({
              id: `${dedupQueueKey}:after-retry`,
              job: "processQueueForWorkerQueue",
              payload: {
                queueKey: dedupQueueKey,
                environmentId: message.environmentId,
              },
              availableAt: new Date(Date.now() + Math.max(debounceMs, CK_SUBQUEUE_RETRY_MS + 100)),
            });
          }
        } catch (error) {
          // The slot is already released; the master-queue consumer fills it after cooloff.
          this.logger.warn("releaseAllConcurrency failed to schedule queue processing", {
            queue: message.queue,
            error,
            service: this.name,
          });
        }

        return released;
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "releaseAllConcurrency",
          [SEMATTRS_MESSAGE_ID]: messageId,
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
        },
      }
    );
  }

  public async removeEnvironmentQueuesFromMasterQueue(
    runtimeEnvironmentId: string,
    organizationId: string,
    projectId: string
  ) {
    // Calculate the master queue shard for this environment
    const masterQueue = this.keys.masterQueueKeyForEnvironment(
      runtimeEnvironmentId,
      this.shardCount
    );

    // Use scanStream to find all matching members
    const stream = this.redis.zscanStream(masterQueue, {
      match: this.keys.queueKey(organizationId, projectId, "*", "*"),
      count: 100,
    });

    return new Promise<void>((resolve, reject) => {
      const matchingQueues: string[] = [];

      stream.on("data", (resultKeys) => {
        // zscanStream returns [member1, score1, member2, score2, ...]
        // We only want the members (even indices)
        for (let i = 0; i < resultKeys.length; i += 2) {
          matchingQueues.push(resultKeys[i]);
        }
      });

      stream.on("end", () => {
        if (matchingQueues.length === 0) return resolve();
        this.redis.zrem(masterQueue, matchingQueues).then(() => resolve(), reject);
      });

      stream.on("error", (err) => reject(err));
    });
  }

  public async clearMessageFromConcurrencySets(params: {
    runId: string;
    orgId: string;
    queue: string;
    concurrencyKey?: string;
    env: RunQueueKeyProducerEnvironment;
  }) {
    return this.#callClearMessageFromConcurrencySets(params);
  }

  async quit() {
    this.abortController.abort();
    clearInterval(this.#idleBlockingDequeueClientReaper);

    await Promise.all([
      this.subscriber.unsubscribe(),
      this.luaDebugSubscriber.unsubscribe(),
      this.subscriber.quit(),
      this.luaDebugSubscriber.quit(),
      this.worker.stop(),
      // Idle connections have no pop in flight, so close them without a QUIT round trip: a socket
      // that silently stopped answering would otherwise hold up shutdown.
      ...this.#idleBlockingDequeueClients.splice(0).map(({ client }) => client.disconnect()),
    ]);

    await this.redis.quit();
  }

  /**
   * Peek all messages on a worker queue (useful for tests or debugging)
   */
  async peekAllOnWorkerQueue(workerQueue: string) {
    const workerQueueKey = this.keys.workerQueueKey(workerQueue);
    return await this.redis.lrange(workerQueueKey, 0, -1);
  }

  /**
   * Create a scan stream for queue current concurrency keys
   */
  public currentConcurrencyScanStream(
    count: number,
    onEnd?: () => void,
    onError?: (error: Error) => void
  ): { stream: Readable; redis: Redis } {
    const pattern = this.keys.currentConcurrencySetKeyScanPattern();
    const stream = this.redis.scanStream({
      match: pattern,
      count,
      type: "set",
    });

    if (onEnd) {
      stream.on("end", onEnd);
    }

    if (onError) {
      stream.on("error", onError);
    }

    return {
      stream,
      redis: this.redis,
    };
  }

  private async handleRedriveMessage(channel: string, message: string) {
    try {
      const { runId, envId, projectId, orgId } = JSON.parse(message) as any;
      if (
        typeof orgId !== "string" ||
        typeof runId !== "string" ||
        typeof envId !== "string" ||
        typeof projectId !== "string"
      ) {
        this.logger.error(
          "handleRedriveMessage: invalid message format: runId, envId, projectId and orgId must be strings",
          { message, channel }
        );
        return;
      }

      const data = await this.readMessage({ orgId, environmentId: envId, messageId: runId });

      if (!data) {
        this.logger.error(`handleRedriveMessage: couldn't read message`, { orgId, runId, channel });
        return;
      }

      await this.enqueueMessage({
        env: {
          id: data.environmentId,
          type: data.environmentType,
          //this isn't used in enqueueMessage
          maximumConcurrencyLimit: -1,
          concurrencyLimitBurstFactor: new Decimal(1.0),
          project: {
            id: data.projectId,
          },
          organization: {
            id: data.orgId,
          },
        },
        message: {
          ...data,
          attempt: 0,
        },
        workerQueue: this.#getWorkerQueueFromMessage(data),
      });

      //remove from the dlq
      const result = await this.redis.zrem(
        this.keys.deadLetterQueueKey({ envId, orgId, projectId }),
        runId
      );

      if (result === 0) {
        this.logger.error(`handleRedriveMessage: couldn't remove message from dlq`, {
          orgId,
          runId,
          channel,
        });
        return;
      }

      this.logger.log(`handleRedriveMessage: redrived item ${runId} from Dead Letter Queue`);
    } catch (error) {
      this.logger.error("Error processing redrive message", { error, message });
    }
  }

  async #trace<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    options?: SpanOptions & { sampleRate?: number }
  ): Promise<T> {
    return this.tracer.startActiveSpan(
      name,
      {
        ...options,
        attributes: {
          ...options?.attributes,
        },
      },
      async (span) => {
        try {
          return await fn(span);
        } catch (e) {
          if (e instanceof Error) {
            span.recordException(e);
          } else {
            span.recordException(new Error(String(e)));
          }

          throw e;
        } finally {
          span.end();
        }
      }
    );
  }

  get #redriveChannel() {
    return `${this.options.name}:redrive`;
  }

  async #setupSubscriber() {
    const channel = this.#redriveChannel;
    this.subscriber.subscribe(channel, (err) => {
      if (err) {
        this.logger.error(`Failed to subscribe to ${channel}`, { error: err });
      } else {
        this.logger.log(`Subscribed to ${channel}`);
      }
    });

    this.subscriber.on("message", this.handleRedriveMessage.bind(this));
  }

  /**
   * Debug lua scripts by publishing to this channel
   *
   * @example
   *
   * ```lua
   * redis.call("PUBLISH", "runqueue:lua:debug", "workerQueueKey: " .. workerQueueKey .. " messageKeyValue -> " .. tostring(messageKeyValue))
   * ```
   */
  async #setupLuaLogSubscriber() {
    this.luaDebugSubscriber.subscribe("runqueue:lua:debug", (err) => {
      if (err) {
        this.logger.error(`Failed to subscribe to runqueue:lua:debug`, { error: err });
      } else {
        this.logger.log(`Subscribed to runqueue:lua:debug`);
      }
    });

    this.luaDebugSubscriber.on("message", (_channel, msg) => {
      this.logger.debug("runqueue lua debug", { msg });
    });
  }

  #startMasterQueueConsumers() {
    if (this.options.masterQueueConsumersDisabled) {
      this.logger.debug("Master queue consumers disabled");

      return;
    }

    for (let i = 0; i < this.shardCount; i++) {
      this.logger.debug(`Starting master queue consumer ${i}`);
      // We will start a consumer for each shard
      this.#startMasterQueueConsumer(i).catch((err) => {
        this.logger.error(`Failed to start master queue consumer ${i}`, { error: err });
      });
    }

    this.logger.debug(`Started ${this.shardCount} master queue consumers`);
  }

  // Shared by every shard's consumer, so one good read covers them all.
  #masterQueueConsumersIntervalState?: MasterQueueConsumersIntervalState;

  #masterQueueConsumersIntervalMs(): number {
    this.#masterQueueConsumersIntervalState ??= {
      fallbackMs: this.options.masterQueueConsumersIntervalFallbackMs,
      onError: (error) =>
        this.logger.error("Failed to read the master queue consumers interval", {
          error,
          service: this.name,
        }),
    };

    return resolveMasterQueueConsumersIntervalMs(
      this.options.masterQueueConsumersIntervalMs,
      this.#masterQueueConsumersIntervalState
    );
  }

  // Shared by every shard's consumer, so one good read covers them all.
  #masterQueueCooloffState?: MasterQueueCooloffState;

  #masterQueueCooloffSettings(): MasterQueueCooloffSettings {
    this.#masterQueueCooloffState ??= {
      onError: (error) =>
        this.logger.error("Failed to read the master queue cooloff overrides", {
          error,
          service: this.name,
        }),
    };

    return resolveMasterQueueCooloffSettings(
      {
        // Don't let the cooloff count be less than 1.
        countThreshold: Math.max(
          1,
          this.options.masterQueueCooloffCountThreshold ??
            MASTER_QUEUE_DEFAULTS.cooloffCountThreshold
        ),
        periodMs: this.options.masterQueueCooloffPeriodMs ?? MASTER_QUEUE_DEFAULTS.cooloffPeriodMs,
      },
      this.options.masterQueueCooloffOverrides,
      this.#masterQueueCooloffState
    );
  }

  #masterQueueSkipRefused(): boolean {
    const read = this.options.masterQueueSkipRefusedEnabled;
    if (!read) return false;
    try {
      this.#masterQueueSkipRefusedLastGood = read() === true;
    } catch (error) {
      this.logger.error("Failed to read the master queue skip-refused setting", {
        error,
        service: this.name,
      });
    }
    return this.#masterQueueSkipRefusedLastGood;
  }

  #slotWakeups(): boolean {
    const read = this.options.slotWakeupsEnabled;
    if (!read) return false;
    try {
      this.#slotWakeupsLastGood = read() === true;
    } catch (error) {
      this.logger.error("Failed to read the slot wake-ups setting", {
        error,
        service: this.name,
      });
    }
    return this.#slotWakeupsLastGood;
  }

  async #startMasterQueueConsumer(shard: number) {
    let lastProcessedAt = Date.now();
    let processedCount = 0;

    const consumerId = nanoid();

    try {
      // Wait after each sweep rather than on a fixed setInterval: the setInterval iterator queues
      // ticks missed during a slow sweep and replays them back to back.
      while (true) {
        await setTimeout(this.#masterQueueConsumersIntervalMs(), null, {
          signal: this.abortController.signal,
        });

        this.logger.verbose(`Processing master queue shard ${shard}`, {
          processedCount,
          lastProcessedAt,
          service: this.name,
          shard,
          consumerId,
        });

        const now = performance.now();

        const [error, results] = await tryCatch(
          this._scriptMetrics.withPath("sweep", () =>
            this.#processMasterQueueShard(
              shard,
              consumerId,
              // A count below 1 would dequeue nothing and strand runs only the sweep can move.
              Math.max(
                1,
                this.options.masterQueueConsumerDequeueCount ??
                  MASTER_QUEUE_DEFAULTS.consumerDequeueCount
              )
            )
          )
        );

        if (error) {
          this.logger.error(`Failed to process master queue shard ${shard}`, {
            error,
            service: this.name,
            shard,
            consumerId,
          });

          continue;
        }

        const duration = performance.now() - now;

        this.logger.verbose(`Processed master queue shard ${shard} in ${duration}ms`, {
          processedCount,
          lastProcessedAt,
          service: this.name,
          shard,
          duration,
          results,
          consumerId,
        });

        processedCount++;
        lastProcessedAt = Date.now();
      }
    } catch (error) {
      if (error instanceof Error && error.name !== "AbortError") {
        throw error;
      }

      this.logger.debug(`Master queue consumer ${shard} stopped`, {
        service: this.name,
        shard,
        processedCount,
        lastProcessedAt,
      });
    }
  }

  // TTL System Methods

  #startTtlConsumers() {
    if (!this.options.ttlSystem) {
      this.logger.debug("TTL system disabled (no ttlSystem config)");
      return;
    }

    if (this.options.ttlSystem.consumersDisabled) {
      this.logger.debug("TTL consumers disabled on this instance");
      return;
    }

    const shardCount = this.options.ttlSystem.shardCount ?? this.shardCount;

    for (let i = 0; i < shardCount; i++) {
      this.logger.debug(`Starting TTL consumer ${i}`);
      this.#startTtlConsumer(i).catch((err) => {
        this.logger.error(`Failed to start TTL consumer ${i}`, { error: err });
      });
    }

    this.logger.debug(`Started ${shardCount} TTL consumers`);
  }

  async #startTtlConsumer(shard: number) {
    if (!this.options.ttlSystem) {
      return;
    }

    const pollIntervalMs = this.options.ttlSystem.pollIntervalMs ?? 1000;
    const batchSize = this.options.ttlSystem.batchSize ?? 100;
    let processedCount = 0;

    try {
      for await (const _ of setInterval(pollIntervalMs, null, {
        signal: this.abortController.signal,
      })) {
        const now = Date.now();

        const [error, expiredRuns] = await tryCatch(
          this._scriptMetrics.withPath("ttl", () => this.#expireTtlRuns(shard, now, batchSize))
        );

        if (error) {
          this.logger.error(`Failed to expire TTL runs for shard ${shard}`, {
            error,
            service: this.name,
            shard,
          });
          continue;
        }

        if (expiredRuns.length > 0) {
          this.logger.debug(`Expired ${expiredRuns.length} TTL runs in shard ${shard}`, {
            service: this.name,
            shard,
            count: expiredRuns.length,
          });
          processedCount += expiredRuns.length;
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name !== "AbortError") {
        throw error;
      }

      this.logger.debug(`TTL consumer ${shard} stopped`, {
        service: this.name,
        shard,
        processedCount,
      });
    }
  }

  /**
   * Atomically expire TTL runs: removes from TTL set, acknowledges from normal queue,
   * and enqueues each run to the TTL worker for DB updates.
   */
  async #expireTtlRuns(
    shard: number,
    now: number,
    batchSize: number
  ): Promise<Array<{ queueKey: string; runId: string; orgId: string }>> {
    const ttlSystem = this.options.ttlSystem;
    if (!ttlSystem) {
      return [];
    }

    const shardCount = ttlSystem.shardCount ?? this.shardCount;
    const ttlQueueKey = this.keys.ttlQueueKeyForShard(shard);
    const keyPrefix = this.options.redis.keyPrefix ?? "";
    const workerQueueKey = keyPrefix + ttlSystem.workerQueueSuffix;
    const workerItemsKey = keyPrefix + ttlSystem.workerItemsSuffix;
    const visibilityTimeoutMs = (ttlSystem.visibilityTimeoutMs ?? 30_000).toString();

    // Atomically get and remove expired runs from TTL set, ack them from normal queues, and enqueue to TTL worker
    const results = await this.#gateCommand("expireTtlRunsTracked")(
      ttlQueueKey,
      keyPrefix,
      now.toString(),
      batchSize.toString(),
      shardCount.toString(),
      workerQueueKey,
      workerItemsKey,
      visibilityTimeoutMs
    );

    if (!results || results.length === 0) {
      return [];
    }

    // Parse the results: each item is "queueKey|runId|orgId"
    const expiredRuns = results.map((member: string) => {
      const [queueKey, runId, orgId] = member.split("|");
      return { queueKey, runId, orgId };
    });

    // Rebalance master queues for all affected queues.
    // Group by master queue key (derived from environment) since different queues
    // may belong to different master queue shards.
    const queuesByMasterKey = new Map<string, string[]>();

    for (const { queueKey } of expiredRuns) {
      const envId = this.keys.envIdFromQueue(queueKey);
      const masterQueueKey = this.keys.masterQueueKeyForEnvironment(envId, this.shardCount);

      const queues = queuesByMasterKey.get(masterQueueKey) ?? [];
      queues.push(queueKey);
      queuesByMasterKey.set(masterQueueKey, queues);
    }

    if (queuesByMasterKey.size > 0) {
      const pipeline = this.redis.pipeline();
      const keyPrefix = this.options.redis.keyPrefix ?? "";

      for (const [masterQueueKey, queueNames] of queuesByMasterKey) {
        // For CK queues, skip the legacy rebalance — the CK index was already
        // updated inside the Lua script, and migrateLegacyMasterQueues would
        // re-add the concrete :ck:bar member to the master queue.
        // Only rebalance non-CK queues here.
        const nonCkQueues = queueNames.filter((q) => !q.includes(":ck:"));
        if (nonCkQueues.length > 0) {
          const uniqueQueueNames = [...new Set(nonCkQueues)];
          pipeline.migrateLegacyMasterQueues(masterQueueKey, keyPrefix, ...uniqueQueueNames);
        }
      }

      await pipeline.exec();
    }

    return expiredRuns;
  }

  /**
   * Get the TTL shard for a queue key
   */
  #getTtlShardForQueue(queueKey: string): number {
    const { envId } = this.keys.descriptorFromQueue(queueKey);
    const shardCount = this.options.ttlSystem?.shardCount ?? this.shardCount;
    return this.keys.masterQueueShardForEnvironment(envId, shardCount);
  }

  async migrateLegacyMasterQueue(legacyMasterQueue: string) {
    const legacyMasterQueueKey = this.keys.legacyMasterQueueKey(legacyMasterQueue);

    this.logger.debug("Migrating legacy master queue", {
      legacyMasterQueueKey,
      service: this.name,
    });

    // Get all items from the legacy master queue
    const queueNames = await this.redis.zrange(legacyMasterQueueKey, 0, -1);

    this.logger.debug("Found items in legacy master queue", {
      queueNames,
      service: this.name,
    });

    // We need to group the items by the new masterQueueKey, so we need to extract out the environmentId from the queue name and calculate the shard
    const queuesByMasterQueueKey = new Map<string, string[]>();

    for (const queueName of queueNames) {
      const environmentId = this.keys.envIdFromQueue(queueName);
      const shard = this.keys.masterQueueShardForEnvironment(environmentId, this.shardCount);
      const masterQueueKey = this.keys.masterQueueKeyForShard(shard);
      queuesByMasterQueueKey.set(masterQueueKey, [
        ...(queuesByMasterQueueKey.get(masterQueueKey) ?? []),
        queueName,
      ]);
    }

    this.logger.debug("Grouping items by new master queue key", {
      queuesByMasterQueueKey: Object.fromEntries(queuesByMasterQueueKey.entries()),
      service: this.name,
    });

    const pipeline = this.redis.pipeline();

    for (const [masterQueueKey, queueNames] of queuesByMasterQueueKey) {
      pipeline.migrateLegacyMasterQueues(
        masterQueueKey,
        this.options.redis.keyPrefix ?? "",
        ...queueNames
      );
    }

    await pipeline.exec();

    this.logger.debug("Migrated legacy master queue", {
      legacyMasterQueueKey,
      service: this.name,
    });
  }

  // This is used for test purposes only
  async processMasterQueueForEnvironment(environmentId: string, maxCount: number = 10) {
    const shard = this.keys.masterQueueShardForEnvironment(environmentId, this.shardCount);

    return this._scriptMetrics.withPath("sweep", () =>
      this.#processMasterQueueShard(shard, environmentId, maxCount)
    );
  }

  // Test-only: directly dequeue from a queue (CK or non-CK). The scripts push onto the worker queue.
  async testDequeueFromMasterQueue(
    shard: number,
    environmentId: string,
    maxCount: number = 10
  ): Promise<DequeuedMessage[]> {
    const masterQueueKey = this.keys.masterQueueKeyForShard(shard);
    const envQueues = await this.queueSelectionStrategy.distributeFairQueuesFromParentQueue(
      masterQueueKey,
      environmentId
    );

    const allMessages: DequeuedMessage[] = [];

    for (const env of envQueues) {
      for (const queue of env.queues) {
        const messages = this.keys.isCkWildcard(queue)
          ? await this.#callDequeueMessagesFromCkQueue({
              ckWildcardQueue: queue,
              shard,
              maxCount,
            })
          : await this.#callDequeueMessagesFromQueue({
              messageQueue: queue,
              shard,
              maxCount,
            });
        allMessages.push(...messages);
      }
    }

    return allMessages;
  }

  async #processMasterQueueShard(shard: number, consumerId: string, maxCount: number = 10) {
    return this.#trace(
      "processMasterQueueShard",
      async (span) => {
        const masterQueueKey = this.keys.masterQueueKeyForShard(shard);

        const envQueues = await this.queueSelectionStrategy.distributeFairQueuesFromParentQueue(
          masterQueueKey,
          consumerId
        );

        // Read once per sweep, so every queue in it uses the same settings.
        const { countThreshold: cooloffCountThreshold, periodMs: cooloffPeriodMs } =
          this.#masterQueueCooloffSettings();

        span.setAttribute("master_queue_key", masterQueueKey);
        span.setAttribute("environment_count", envQueues.length);
        span.setAttribute("max_count", maxCount);
        span.setAttribute("cooloff_count_threshold", cooloffCountThreshold);
        span.setAttribute("cooloff_period_ms", cooloffPeriodMs);

        const skipRefused = this.#masterQueueSkipRefused();
        span.setAttribute("skip_refused_enabled", skipRefused);
        // Parking a queue after one refusal at its own limit relies on releases, resumes and limit
        // raises waking it, so it needs the slot wake-ups too. Without them it keeps the ramp.
        const parkRefusedQueues = skipRefused && this.#slotWakeups();

        const result: MasterQueueShardSweepResult = {
          attemptedQueues: 0,
          cooloffSkippedQueues: 0,
          cooloffParkedQueues: 0,
          messagesDequeued: 0,
        };

        if (envQueues.length === 0) {
          return result;
        }

        let attemptedEnvs = 0;
        let envThrottledCount = 0;
        let queueThrottledCount = 0;

        for (const env of envQueues) {
          attemptedEnvs++;

          for (const queue of env.queues) {
            let cooloffState: QueueCooloffState = this._queueCooloffStates.get(queue) ?? {
              _tag: "normal",
              consecutiveFailures: 0,
            };

            if (cooloffState._tag === "cooloff") {
              if (cooloffState.cooloffExpiresAt > Date.now()) {
                result.cooloffSkippedQueues++;
                continue;
              } else {
                this._queueCooloffStates.delete(queue);
                // Start counting again, so an empty result now counts toward the next cooloff.
                cooloffState = { _tag: "normal", consecutiveFailures: 0 };
              }
            }

            result.attemptedQueues++;

            const outcome: { throttled?: "env" | "queue" } = {};

            // Attempt to dequeue from this queue
            // Dispatch CK wildcard queues to the CK-aware dequeue path
            const dequeuePromise = this.keys.isCkWildcard(queue)
              ? this.#callDequeueMessagesFromCkQueue({
                  ckWildcardQueue: queue,
                  shard,
                  maxCount,
                })
              : this.#callDequeueMessagesFromQueue({
                  messageQueue: queue,
                  shard,
                  maxCount,
                  outcome,
                });

            const [error, messages] = await tryCatch(dequeuePromise);

            if (error) {
              this.logger.error(
                `[processMasterQueueShard][${this.name}] Failed to dequeue from queue`,
                {
                  error,
                  queue,
                }
              );

              continue;
            }

            if (messages.length > 0) {
              // Reset cooloff state on successful dequeue
              this._queueCooloffStates.delete(queue);
            }

            if (messages.length === 0) {
              if (outcome.throttled) {
                this._sweepRefused.add(1, {
                  reason: outcome.throttled,
                  acted: outcome.throttled === "queue" ? parkRefusedQueues : skipRefused,
                });
              }

              if (parkRefusedQueues && outcome.throttled === "queue") {
                // At its own limit: skip the consecutive-empties ramp. Ack, nack,
                // releaseAllConcurrency and limit changes schedule processQueueForWorkerQueue
                // (which ignores cooloff); for the rest (sweeper ack, repair clear) the
                // delay is bounded by the cooloff period.
                queueThrottledCount++;
                this._queueCooloffStates.set(queue, {
                  _tag: "cooloff",
                  cooloffExpiresAt: Date.now() + cooloffPeriodMs,
                });
                result.cooloffParkedQueues++;
              } else if (cooloffState._tag === "normal") {
                // Count this empty result first, so a threshold of N parks after N empty results.
                const consecutiveFailures = cooloffState.consecutiveFailures + 1;

                this.logger.debug("Evaluating cooloff state", {
                  queue,
                  cooloffState,
                  cooloffCountThreshold,
                  consecutiveFailures,
                });

                if (consecutiveFailures >= cooloffCountThreshold) {
                  this.logger.debug("Setting cooloff state", {
                    queue,
                    cooloffState,
                    cooloffCountThreshold,
                    consecutiveFailures,
                    cooloffExpiresAt: new Date(Date.now() + cooloffPeriodMs),
                  });

                  this._queueCooloffStates.set(queue, {
                    _tag: "cooloff",
                    cooloffExpiresAt: Date.now() + cooloffPeriodMs,
                  });
                  result.cooloffParkedQueues++;
                } else {
                  this._queueCooloffStates.set(queue, {
                    _tag: "normal",
                    consecutiveFailures,
                  });
                }
              }

              if (skipRefused && outcome.throttled === "env") {
                // The env is full, so its remaining queues would all return nothing this tick.
                envThrottledCount++;
                break;
              }

              continue;
            }

            result.messagesDequeued += messages.length;

            this.#logWorkerQueuePushes(messages);
          }
        }

        span.setAttribute("attempted_envs", attemptedEnvs);
        span.setAttribute("attempted_queues", result.attemptedQueues);
        span.setAttribute("messages_dequeued", result.messagesDequeued);
        span.setAttribute("cooloff_skipped_queues", result.cooloffSkippedQueues);
        span.setAttribute("cooloff_parked_queues", result.cooloffParkedQueues);
        span.setAttribute("env_throttled_count", envThrottledCount);
        span.setAttribute("queue_throttled_count", queueThrottledCount);

        return result;
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SEMATTRS_MESSAGING_OPERATION]: "receive",
          [SEMATTRS_MESSAGING_SYSTEM]: "runqueue",
        },
      }
    );
  }

  async #processQueueForWorkerQueue(queueKey: string, environmentId: string) {
    const shard = this.keys.masterQueueShardForEnvironment(environmentId, this.shardCount);

    this.logger.debug("processQueueForWorkerQueue", {
      queueKey,
      shard,
      service: this.name,
    });

    // Dispatch CK wildcard queues to the CK-aware dequeue path
    const messages = this.keys.isCkWildcard(queueKey)
      ? await this.#callDequeueMessagesFromCkQueue({
          ckWildcardQueue: queueKey,
          shard,
          maxCount: 10,
        })
      : await this.#callDequeueMessagesFromQueue({
          messageQueue: queueKey,
          shard,
          maxCount: 10,
        });

    if (messages.length === 0) {
      return;
    }

    this.#logWorkerQueuePushes(messages);

    if (messages.length === 10) {
      await this.#processQueueForWorkerQueue(queueKey, environmentId);
    }
  }

  /** The dequeue scripts push each admitted run onto its worker queue; this only logs where. */
  #logWorkerQueuePushes(messages: DequeuedMessage[]) {
    // The dequeue scripts return only runs they pushed, so each one reached a worker queue.
    if (this._scriptMetrics.enabled) this._scriptMetrics.recordDequeueWait(messages);
    this.logger.debug("enqueueMessagesToWorkerQueues", {
      service: this.name,
      operations: messages.map((message) => ({
        workerQueueKey: this.keys.workerQueueKey(this.#getWorkerQueueFromMessage(message.message)),
        messageId: message.messageId,
      })),
    });
  }

  /**
   * A refused push leaves its run in its queue and returns nothing, which otherwise looks the
   * same as a queue with no capacity. The count is of refusals: runs deferred without a push
   * because their worker queue already refused in the same call are not counted.
   */
  #recordWorkerQueuePushFailures(
    span: Span,
    queue: string,
    failures: [number, string] | false | null | undefined
  ) {
    if (!failures) return;
    const [count, error] = failures;
    span.setAttribute("worker_queue_push_failures", count);
    this.logger.error("Dequeue script could not push runs to their worker queue", {
      service: this.name,
      queue,
      count,
      error,
    });
  }

  /** ARGV for workerQueuePushHelpersLua: the overrides JSON and the unprefixed worker queue key prefix. */
  #ckMaxRunsPerKey(): number {
    let value: number | undefined;
    try {
      value = this.options.ckMaxRunsPerKey?.();
    } catch (error) {
      this.logger.error("Failed to read the concurrency-key max runs per key", {
        error,
        service: this.name,
      });
      return 1;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) return 1;
    return Math.min(100, Math.max(1, Math.floor(value)));
  }

  #workerQueuePushArgs(): [string, string] {
    return [this.workerQueueResolver.overridesJson(), this.keys.workerQueueKey("")];
  }

  /**
   * Calls the appropriate Lua enqueue script variant (plain, TTL, CK, or TTL+CK).
   *
   * Each variant receives the same fast-path keys/args in addition to its own specific keys.
   * The Lua script returns 1 (fast path taken) or 0 (slow path taken).
   *
   * All four variants share this KEYS layout:
   *   KEYS[1..N]  = variant-specific keys (queue, message, concurrency, env, master, TTL, CK index)
   *   KEYS[N+1]   = workerQueueKey        (fast-path: RPUSH target)
   *   KEYS[N+2]   = queueConcurrencyLimitKey
   *   KEYS[N+3]   = envConcurrencyLimitKey
   *   KEYS[N+4]   = envConcurrencyLimitBurstFactorKey
   *
   * And this ARGV layout (appended after variant-specific args):
   *   messageKeyValue              (fast-path: value to RPUSH into worker queue)
   *   defaultEnvConcurrencyLimit   (fallback if no Redis key set)
   *   defaultEnvConcurrencyBurstFactor
   *   currentTime                  (ms timestamp for ZRANGEBYSCORE availability check)
   *   enableFastPath               ('1' or '0')
   *
   * @returns true if the fast path was taken (message pushed directly to worker queue)
   */
  #queueMetricsGaugeArg(): string {
    // Gauge gate ARGV: enabled AND sampled-in (sampling applies to the gauge, not counters).
    return this.options.queueMetrics?.sampledSync() ? "1" : "0";
  }

  /**
   * Records a parking dequeue's blocks (the reply's sixth slot, absent when it handled none):
   * [parked, retried below the rate, retried with no pool, backlog or -1, longest park ms,
   * then parks per GATE_PARK_LENGTH_BUCKETS]. Per-queue detail goes on the span only.
   */
  #recordGateParks(span: Span, stats: number[] | undefined): void {
    if (!stats) return;
    const value = (i: number) => Number(stats[i]) || 0;
    const outcomes = [
      ["parked", value(0)],
      ["retried_below_rate", value(1)],
      ["retried_no_pool", value(2)],
    ] as const;
    for (const [outcome, count] of outcomes) {
      if (count <= 0) continue;
      span.setAttribute(`gate_park_${outcome}`, count);
      this._gateParkBlocks.add(count, { outcome });
    }
    const backlog = Number(stats[3]);
    if (Number.isFinite(backlog) && backlog >= 0) {
      span.setAttribute("gate_park_backlog", backlog);
      this._gateParkBacklog.record(backlog);
    }
    if (value(0) > 0) span.setAttribute("gate_park_max_ms", value(4));
    GATE_PARK_LENGTH_BUCKETS.forEach((bucket, i) => {
      const count = value(5 + i);
      if (count > 0) this._gateParkLength.add(count, { bucket });
    });
  }

  // Gauge returned on a script reply as a flat [ql, cc, lim, eql, ec, elim, thr] array,
  // plus an optional [ckq, ckw] tail on CK-path scripts.
  // Unlike counters, gauges are NOT base-normalized: the q label keeps its :ck: suffix so
  // the CK-aggregate and per-subqueue readings stay distinguishable; the consumer's mapEntry
  // strips :ck: to the base queue_name and the MV maxes them into one row.
  #emitGauge(queue: string, gauge: number[]): void {
    if (!Array.isArray(gauge) || gauge.length < 7) return;
    const [ql, cc, lim, eql, ec, elim, thr, ckq, ckw] = gauge;
    const fields: Record<string, string | number> = {
      op: "gauge",
      q: queue,
      ql,
      cc,
      lim,
      eql,
      ec,
      elim,
      thr,
    };
    if (gauge.length >= 9) {
      fields.ckq = ckq;
      fields.ckw = ckw;
    }
    if (gauge.length >= 11) {
      fields.tcc = gauge[9];
      fields.tlim = gauge[10];
    }
    this.options.queueMetrics?.emitGauge(queue, fields);
  }

  /**
   * Meters one dequeue script execution: wall-clock EVALSHA latency split by whether a
   * reconcile pass ran, plus the reconcile counters the script tallied on its reply.
   * Counters land on the run-queue meter, the span gets drill-down attributes, and any
   * prune is logged with the queue so a leak can be traced to its source.
   */
  #recordDequeueScript(
    span: Span,
    script: "queue" | "ck",
    queue: string,
    startedAt: number,
    reconcileReply: unknown
  ): void {
    const reconcile = this.#parseReconcileReply(reconcileReply);
    const passes = reconcile ? reconcile.passesGroup + reconcile.passesGate : 0;
    const path = this._scriptMetrics.currentPath;

    this._dequeueScriptDuration.record(performance.now() - startedAt, {
      script,
      reconciled: passes > 0,
      ...(path ? { path } : {}),
    });

    if (!reconcile) return;

    if (reconcile.passesGroup > 0) {
      this._reconcilePasses.add(reconcile.passesGroup, { set_kind: "group" });
    }
    if (reconcile.passesGate > 0) {
      this._reconcilePasses.add(reconcile.passesGate, { set_kind: "gate" });
    }
    if (reconcile.cooldown > 0) {
      this._reconcileSkipped.add(reconcile.cooldown, { reason: "cooldown" });
    }
    if (reconcile.budgetExhausted > 0) {
      this._reconcileSkipped.add(reconcile.budgetExhausted, { reason: "budget" });
    }
    if (reconcile.disabled > 0) {
      this._reconcileSkipped.add(reconcile.disabled, { reason: "disabled" });
    }
    if (reconcile.scanned > 0) {
      this._reconcileScanned.add(reconcile.scanned);
    }
    if (reconcile.prunedGone > 0) {
      this._reconcilePruned.add(reconcile.prunedGone, { rule: "gone" });
    }
    if (reconcile.prunedOrphan > 0) {
      this._reconcilePruned.add(reconcile.prunedOrphan, { rule: "orphan" });
    }
    if (reconcile.unblocked > 0) {
      this._reconcileUnblocked.add(reconcile.unblocked);
    }

    const pruned = reconcile.prunedGone + reconcile.prunedOrphan;

    span.setAttributes({
      reconcile_passes: passes,
      reconcile_cooldown: reconcile.cooldown,
      reconcile_budget_exhausted: reconcile.budgetExhausted,
      reconcile_disabled: reconcile.disabled,
      reconcile_scanned: reconcile.scanned,
      reconcile_pruned: pruned,
      reconcile_unblocked: reconcile.unblocked,
    });

    if (pruned > 0) {
      this.logger.warn("RunQueue reconcile pruned leaked concurrency members", {
        queue,
        script,
        ...reconcile,
        service: this.name,
      });
    }
  }

  #parseReconcileReply(reply: unknown): ReconcileCounters | null {
    if (!Array.isArray(reply) || reply.length < 9) return null;
    const at = (i: number) => {
      const v = reply[i];
      return typeof v === "number" ? v : Number(v) || 0;
    };
    return {
      passesGroup: at(0),
      passesGate: at(1),
      cooldown: at(2),
      budgetExhausted: at(3),
      scanned: at(4),
      prunedGone: at(5),
      prunedOrphan: at(6),
      unblocked: at(7),
      disabled: at(8),
    };
  }

  #concurrencyKeyFromQueue(queue: string): string | undefined {
    const idx = queue.indexOf(":ck:");
    return idx === -1 || idx + 4 >= queue.length ? undefined : queue.slice(idx + 4);
  }

  #emitQueueMetric(shardKey: string, fields: Record<string, string | number>): void {
    // Counters roll up per BASE queue: normalize the CK-qualified queue to its base so all
    // concurrency keys share one monotonic odometer (and one shard/order key), matching the
    // base queue_name the consumer buckets on. A real concurrency key rides along as `ck`,
    // driving a SEPARATE per-key odometer on the same entry (per-key history tier).
    const baseQueue = this.keys.baseQueueKeyFromQueue(shardKey);
    let baseFields = fields;
    if (typeof fields.q === "string") {
      baseFields = { ...fields, q: this.keys.baseQueueKeyFromQueue(fields.q) };
      const ck = this.#concurrencyKeyFromQueue(fields.q);
      if (ck && ck !== "*") baseFields.ck = ck;
    }
    this.options.queueMetrics?.emit(baseQueue, baseFields);
  }

  async #callEnqueueMessage(
    message: OutputPayloadV2,
    ttlInfo?: {
      ttlExpiresAt: number;
      ttlQueueKey: string;
      ttlMember: string;
    },
    enableFastPath: boolean = false
  ): Promise<boolean> {
    // --- Slow-path keys (used by all variants) ---
    const queueKey = message.queue;
    const messageKey = this.keys.messageKey(message.orgId, message.runId);
    const queueCurrentConcurrencyKey = this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue);
    const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(message.queue);
    const queueCurrentDequeuedKey = this.keys.queueCurrentDequeuedKeyFromQueue(message.queue);
    const envCurrentDequeuedKey = this.keys.envCurrentDequeuedKeyFromQueue(message.queue);
    const envQueueKey = this.keys.envQueueKeyFromQueue(message.queue);
    const masterQueueKey = this.keys.masterQueueKeyForEnvironment(
      message.environmentId,
      this.shardCount
    );

    // --- Fast-path keys (appended to each variant's KEYS) ---
    const workerQueueKey = this.keys.workerQueueKey(message.workerQueue);
    const queueConcurrencyLimitKey = this.keys.queueConcurrencyLimitKeyFromQueue(message.queue);
    const envConcurrencyLimitKey = this.keys.envConcurrencyLimitKeyFromQueue(message.queue);
    const envConcurrencyLimitBurstFactorKey = this.keys.envConcurrencyLimitBurstFactorKeyFromQueue(
      message.queue
    );
    // The value stored in the worker queue list — used to look up the message payload on dequeue
    const messageKeyValue = messageKey;

    const queueName = message.queue;
    const messageId = message.runId;
    const messageData = JSON.stringify(message);
    const messageScore = String(message.timestamp);
    const currentTimeMs = Date.now();
    const shouldEnableFastPath = enableFastPath && message.timestamp <= currentTimeMs;
    const currentTime = String(currentTimeMs);
    const enableFastPathArg = shouldEnableFastPath ? "1" : "0";
    const metricsGaugeArg = this.#queueMetricsGaugeArg();
    const defaultEnvConcurrencyLimit = String(this.options.defaultEnvConcurrency);
    const defaultEnvConcurrencyBurstFactor = String(
      this.options.defaultEnvConcurrencyBurstFactor ?? 1.0
    );

    this.logger.debug("Calling enqueueMessage", {
      queueKey,
      messageKey,
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      envQueueKey,
      queueName,
      messageId,
      messageData,
      messageScore,
      masterQueueKey,
      enableFastPath,
      shouldEnableFastPath,
      ttlInfo,
      service: this.name,
    });

    // Every gauge-carrying script returns a 2-tuple [originalReturn, gauge|null].
    let result: [number, number[] | null];

    // Use CK-aware enqueue for messages with concurrency keys
    if (message.concurrencyKey) {
      const ckIndexKey = this.keys.ckIndexKeyFromQueue(message.queue);
      const ckWildcardName = this.keys.toCkWildcard(message.queue);
      const lengthCounterKey = this.keys.queueLengthCounterKeyFromQueue(message.queue);
      const baseQueueKey = this.keys.baseQueueKeyFromQueue(message.queue);
      const ckKeyPrefix = this.options.redis.keyPrefix ?? "";
      const groupConcurrencyKey = this.keys.queueGroupConcurrencyKeyFromQueue(message.queue);
      const totalConcurrencyLimitKey = this.keys.queueTotalConcurrencyLimitKeyFromQueue(
        message.queue
      );
      const totalConcurrencyEnabledArg = this.options.totalConcurrencyEnabled ? "1" : "0";

      if (ttlInfo) {
        result = await this.#gateCommand("enqueueMessageWithTtlCkTracked")(
          // keys
          masterQueueKey,
          queueKey,
          messageKey,
          queueCurrentConcurrencyKey,
          envCurrentConcurrencyKey,
          queueCurrentDequeuedKey,
          envCurrentDequeuedKey,
          envQueueKey,
          ttlInfo.ttlQueueKey,
          ckIndexKey,
          workerQueueKey,
          queueConcurrencyLimitKey,
          envConcurrencyLimitKey,
          envConcurrencyLimitBurstFactorKey,
          lengthCounterKey,
          baseQueueKey,
          groupConcurrencyKey,
          totalConcurrencyLimitKey,
          // args
          queueName,
          messageId,
          messageData,
          messageScore,
          ttlInfo.ttlMember,
          String(ttlInfo.ttlExpiresAt),
          ckWildcardName,
          messageKeyValue,
          defaultEnvConcurrencyLimit,
          defaultEnvConcurrencyBurstFactor,
          currentTime,
          enableFastPathArg,
          ckKeyPrefix,
          String(this.counterTtlSeconds),
          totalConcurrencyEnabledArg,
          this.options.gatesEnabled ? "1" : "0",
          this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
          metricsGaugeArg
        );
      } else {
        result = await this.#gateCommand("enqueueMessageCkTracked")(
          // keys
          masterQueueKey,
          queueKey,
          messageKey,
          queueCurrentConcurrencyKey,
          envCurrentConcurrencyKey,
          queueCurrentDequeuedKey,
          envCurrentDequeuedKey,
          envQueueKey,
          ckIndexKey,
          workerQueueKey,
          queueConcurrencyLimitKey,
          envConcurrencyLimitKey,
          envConcurrencyLimitBurstFactorKey,
          lengthCounterKey,
          baseQueueKey,
          groupConcurrencyKey,
          totalConcurrencyLimitKey,
          // args
          queueName,
          messageId,
          messageData,
          messageScore,
          ckWildcardName,
          messageKeyValue,
          defaultEnvConcurrencyLimit,
          defaultEnvConcurrencyBurstFactor,
          currentTime,
          enableFastPathArg,
          ckKeyPrefix,
          String(this.counterTtlSeconds),
          totalConcurrencyEnabledArg,
          this.options.gatesEnabled ? "1" : "0",
          this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
          metricsGaugeArg
        );
      }
    } else if (ttlInfo) {
      // Use the TTL-aware enqueue that atomically adds to both queues
      result = await this.#gateCommand("enqueueMessageWithTtl")(
        // keys
        masterQueueKey,
        queueKey,
        messageKey,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        ttlInfo.ttlQueueKey,
        workerQueueKey,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envConcurrencyLimitBurstFactorKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
        this.keys.queueTotalConcurrencyLimitKeyFromQueue(message.queue),
        // args
        queueName,
        messageId,
        messageData,
        messageScore,
        ttlInfo.ttlMember,
        String(ttlInfo.ttlExpiresAt),
        messageKeyValue,
        defaultEnvConcurrencyLimit,
        defaultEnvConcurrencyBurstFactor,
        currentTime,
        enableFastPathArg,
        this.options.redis.keyPrefix ?? "",
        this.options.gatesEnabled ? "1" : "0",
        this.options.totalConcurrencyEnabled ? "1" : "0",
        this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
        metricsGaugeArg
      );
    } else {
      result = await this.#gateCommand("enqueueMessage")(
        // keys
        masterQueueKey,
        queueKey,
        messageKey,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        workerQueueKey,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envConcurrencyLimitBurstFactorKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
        this.keys.queueTotalConcurrencyLimitKeyFromQueue(message.queue),
        // args
        queueName,
        messageId,
        messageData,
        messageScore,
        messageKeyValue,
        defaultEnvConcurrencyLimit,
        defaultEnvConcurrencyBurstFactor,
        currentTime,
        enableFastPathArg,
        this.options.redis.keyPrefix ?? "",
        this.options.gatesEnabled ? "1" : "0",
        this.options.totalConcurrencyEnabled ? "1" : "0",
        this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
        metricsGaugeArg
      );
    }

    const [enqueueResult, gauge] = result;
    if (gauge) this.#emitGauge(queueName, gauge);
    return enqueueResult === 1;
  }

  async #callDequeueMessagesFromQueue({
    messageQueue,
    shard,
    maxCount,
    outcome,
  }: {
    messageQueue: string;
    shard: number;
    maxCount: number;
    /** Set to the limit ('env' | 'queue') that made the script return nothing, if any. */
    outcome?: { throttled?: "env" | "queue" };
  }): Promise<DequeuedMessage[]> {
    return this.#trace("callDequeueMessagesFromQueue", async (span) => {
      span.setAttributes({
        messageQueue,
        shard,
        maxCount,
      });

      const queueConcurrencyLimitKey = this.keys.queueConcurrencyLimitKeyFromQueue(messageQueue);
      const queueCurrentConcurrencyKey =
        this.keys.queueCurrentConcurrencyKeyFromQueue(messageQueue);
      const envConcurrencyLimitKey = this.keys.envConcurrencyLimitKeyFromQueue(messageQueue);
      const envConcurrencyLimitBurstFactorKey =
        this.keys.envConcurrencyLimitBurstFactorKeyFromQueue(messageQueue);
      const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(messageQueue);
      const messageKeyPrefix = this.keys.messageKeyPrefixFromQueue(messageQueue);
      const envQueueKey = this.keys.envQueueKeyFromQueue(messageQueue);
      const masterQueueKey = this.keys.masterQueueKeyForShard(shard);

      // Get TTL queue key if TTL system is enabled
      const ttlShardCount = this.options.ttlSystem?.shardCount ?? this.shardCount;
      const ttlShard = this.keys.masterQueueShardForEnvironment(
        this.keys.envIdFromQueue(messageQueue),
        ttlShardCount
      );
      const ttlQueueKey = this.options.ttlSystem ? this.keys.ttlQueueKeyForShard(ttlShard) : "";

      this.logger.debug("#callDequeueMessagesFromQueue", {
        messageQueue,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envConcurrencyLimitBurstFactorKey,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        messageKeyPrefix,
        envQueueKey,
        masterQueueKey,
        ttlQueueKey,
        shard,
        maxCount,
      });

      const metricsGaugeArg = this.#queueMetricsGaugeArg();
      const scriptStartedAt = performance.now();

      const reply = await this.#gateCommand("dequeueMessagesFromQueue")(
        //keys
        messageQueue,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envConcurrencyLimitBurstFactorKey,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        messageKeyPrefix,
        envQueueKey,
        masterQueueKey,
        ttlQueueKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(messageQueue),
        this.keys.queueTotalConcurrencyLimitKeyFromQueue(messageQueue),
        //args
        messageQueue,
        String(Date.now()),
        String(this.options.defaultEnvConcurrency),
        String(this.options.defaultEnvConcurrencyBurstFactor ?? 1),
        this.options.redis.keyPrefix ?? "",
        String(maxCount),
        this.options.gatesEnabled ? "1" : "0",
        this.options.totalConcurrencyEnabled ? "1" : "0",
        this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
        ...this.reconcileArgs,
        ...this.#workerQueuePushArgs(),
        metricsGaugeArg
      );

      /**
       * Reply is [flatMessages|null, gauge|null, reconcile|null, pushFailures|null,
       * throttled|null]: emit the gauge (read atomically inside the script, present on the
       * throttle/empty paths too), meter the script and any reconcile work and worker-queue
       * push failures, report which limit ('env' | 'queue') refused an empty call, and keep
       * element 0 as the array.
       */
      this.#recordDequeueScript(span, "queue", messageQueue, scriptStartedAt, reply?.[2]);
      this.#recordWorkerQueuePushFailures(span, messageQueue, reply?.[3]);
      const gauge = reply?.[1] ?? null;
      if (gauge) this.#emitGauge(messageQueue, gauge);
      const result = reply?.[0] ?? null;
      const throttled = reply?.[4];
      if (throttled === "env" || throttled === "queue") {
        span.setAttribute("throttled", throttled);
        if (outcome) outcome.throttled = throttled;
      }

      if (!result) {
        span.setAttribute("message_count", 0);

        return [];
      }

      this.logger.debug("dequeueMessagesFromQueue raw result", {
        result,
        service: this.name,
      });

      const messages = [];
      for (let i = 0; i < result.length; i += 3) {
        const messageId = result[i];
        const messageScore = result[i + 1];
        const rawMessage = result[i + 2];

        //read message
        const parsedMessage = OutputPayload.safeParse(JSON.parse(rawMessage));
        if (!parsedMessage.success) {
          this.logger.error(`[${this.name}] Failed to parse message`, {
            messageId,
            error: parsedMessage.error,
            service: this.name,
          });

          continue;
        }

        const message = parsedMessage.data;

        messages.push({
          messageId,
          messageScore,
          message,
        });
      }

      this.logger.debug("dequeueMessagesFromQueue parsed result", {
        messages,
        service: this.name,
      });

      const filteredMessages = messages.filter(Boolean) as DequeuedMessage[];

      span.setAttribute("message_count", filteredMessages.length);

      return filteredMessages;
    });
  }

  async #callDequeueMessagesFromCkQueue({
    ckWildcardQueue,
    shard,
    maxCount,
  }: {
    ckWildcardQueue: string;
    shard: number;
    maxCount: number;
  }): Promise<DequeuedMessage[]> {
    return this.#trace("callDequeueMessagesFromCkQueue", async (span) => {
      span.setAttributes({
        ckWildcardQueue,
        shard,
        maxCount,
      });

      const ckIndexKey = this.keys.ckIndexKeyFromQueue(ckWildcardQueue);
      const queueConcurrencyLimitKey = this.keys.queueConcurrencyLimitKeyFromQueue(ckWildcardQueue);
      const envConcurrencyLimitKey = this.keys.envConcurrencyLimitKeyFromQueue(ckWildcardQueue);
      const envConcurrencyLimitBurstFactorKey =
        this.keys.envConcurrencyLimitBurstFactorKeyFromQueue(ckWildcardQueue);
      const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(ckWildcardQueue);
      const messageKeyPrefix = this.keys.messageKeyPrefixFromQueue(ckWildcardQueue);
      const envQueueKey = this.keys.envQueueKeyFromQueue(ckWildcardQueue);
      const masterQueueKey = this.keys.masterQueueKeyForShard(shard);

      // Get TTL queue key if TTL system is enabled
      const ttlShardCount = this.options.ttlSystem?.shardCount ?? this.shardCount;
      const ttlShard = this.keys.masterQueueShardForEnvironment(
        this.keys.envIdFromQueue(ckWildcardQueue),
        ttlShardCount
      );
      const ttlQueueKey = this.options.ttlSystem ? this.keys.ttlQueueKeyForShard(ttlShard) : "";

      this.logger.debug("#callDequeueMessagesFromCkQueue", {
        ckWildcardQueue,
        ckIndexKey,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envCurrentConcurrencyKey,
        messageKeyPrefix,
        envQueueKey,
        masterQueueKey,
        ttlQueueKey,
        shard,
        maxCount,
      });

      const lengthCounterKey = this.keys.queueLengthCounterKeyFromQueue(ckWildcardQueue);
      const runningCounterKey = this.keys.queueRunningCounterKeyFromQueue(ckWildcardQueue);

      const maxRunsPerKey = this.#ckMaxRunsPerKey();
      span.setAttribute("max_runs_per_key", maxRunsPerKey);

      const metricsGaugeArg = this.#queueMetricsGaugeArg();
      // Only the parking script takes the park rate and longest park.
      const parking = this.#gateParkOn();
      const argsTail: [string] | [string, string, string] =
        parking && this.gatePark
          ? [
              String(this.gatePark.rechecksPerSecond),
              String(boundedInt(this.#gateParkMaxMs(), 60_000, 1000, 600_000)),
              metricsGaugeArg,
            ]
          : [metricsGaugeArg];
      const scriptStartedAt = performance.now();

      const reply = await this.#gateCommand("dequeueMessagesFromCkQueueTracked", parking)(
        //keys
        ckIndexKey,
        queueConcurrencyLimitKey,
        envConcurrencyLimitKey,
        envConcurrencyLimitBurstFactorKey,
        envCurrentConcurrencyKey,
        messageKeyPrefix,
        envQueueKey,
        masterQueueKey,
        ttlQueueKey,
        lengthCounterKey,
        runningCounterKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(ckWildcardQueue),
        this.keys.queueTotalConcurrencyLimitKeyFromQueue(ckWildcardQueue),
        //args
        ckWildcardQueue,
        String(Date.now()),
        String(this.options.defaultEnvConcurrency),
        String(this.options.defaultEnvConcurrencyBurstFactor ?? 1),
        this.options.redis.keyPrefix ?? "",
        String(maxCount),
        this.options.totalConcurrencyEnabled ? "1" : "0",
        this.options.gatesEnabled ? "1" : "0",
        this.options.concurrencyKeyLimitsEnabled ? "1" : "0",
        ...this.reconcileArgs,
        this.gateSkipAheadArg,
        ...this.#workerQueuePushArgs(),
        String(maxRunsPerKey),
        ...argsTail
      );

      /** Reply is [flatMessages|null, gauge|null, reconcile|null, skipAheadExhausted?, workerQueuePushFailures?, parks?]; the CK aggregate gauge rides here. */
      this.#recordDequeueScript(span, "ck", ckWildcardQueue, scriptStartedAt, reply?.[2]);
      this.#recordWorkerQueuePushFailures(span, ckWildcardQueue, reply?.[4]);
      if (Number(reply?.[3]) === 1) {
        span.setAttribute("gate_skip_ahead_exhausted", true);
        this._gateSkipAheadExhausted.add(1);
      }
      this.#recordGateParks(span, reply?.[5]);
      const gauge = reply?.[1] ?? null;
      if (gauge) this.#emitGauge(ckWildcardQueue, gauge);
      const result = reply?.[0] ?? null;

      if (!result) {
        span.setAttribute("message_count", 0);
        return [];
      }

      this.logger.debug("dequeueMessagesFromCkQueue raw result", {
        result,
        service: this.name,
      });

      const messages = [];
      for (let i = 0; i < result.length; i += 3) {
        const messageId = result[i];
        const messageScore = result[i + 1];
        const rawMessage = result[i + 2];

        const parsedMessage = OutputPayload.safeParse(JSON.parse(rawMessage));
        if (!parsedMessage.success) {
          this.logger.error(`[${this.name}] Failed to parse CK message`, {
            messageId,
            error: parsedMessage.error,
            service: this.name,
          });
          continue;
        }

        messages.push({
          messageId,
          messageScore,
          message: parsedMessage.data,
        });
      }

      const filteredMessages = messages.filter(Boolean) as DequeuedMessage[];
      span.setAttribute("message_count", filteredMessages.length);
      return filteredMessages;
    });
  }

  async #callDequeueMessageFromWorkerQueues({
    workerQueues: requestedWorkerQueues,
    blockingPop,
    blockingPopTimeoutSeconds,
  }: {
    workerQueues: WorkerQueueSelection[];
    blockingPop: boolean;
    blockingPopTimeoutSeconds: number;
  }): Promise<DequeuedWorkerQueueMessage | undefined> {
    const workerQueues = weightedWorkerQueueOrder(requestedWorkerQueues);
    if (workerQueues.length === 0 || this.abortController.signal.aborted) {
      return;
    }

    const workerQueueKeys = workerQueues.map((queue) => this.keys.workerQueueKey(queue));
    let messageKey: string;
    let selectedQueueIndex: number;
    let workerQueueLength: number;
    let selectedWorkerQueueLength: number;
    const queueAttributes =
      workerQueues.length === 1
        ? { workerQueue: workerQueues[0], workerQueueKey: workerQueueKeys[0] }
        : { workerQueues, workerQueueKeys };

    if (blockingPop) {
      // A timeout of 0 blocks for as long as Redis has nothing, and one too long for a Node timer
      // keeps blocking too: neither gets a deadline.
      const deadlineMs = blockingPopTimeoutSeconds * 1000 + BLOCKING_POP_DEADLINE_MARGIN_MS;
      // Each flag is read once, so the whole pop sees one setting.
      const deadlineEnabled = this.#blockingPopDeadlineEnabled();
      // A reused connection may have died silently, and only the deadline gets a pop off one.
      const poolingEnabled = deadlineEnabled && this.#blockingPopPoolEnabled();
      const deadlineArmed =
        blockingPopTimeoutSeconds > 0 && deadlineMs <= MAX_TIMER_DELAY_MS && deadlineEnabled;
      const pooled = deadlineArmed && poolingEnabled;
      const blockingClient = this.#acquireBlockingDequeueClient(pooled, poolingEnabled);
      // Not quit(): Redis holds a QUIT until the blocked BLPOP returns, so a run pushed in the
      // meantime would be popped for a caller that is shutting down. A run Redis pops in the same
      // pass in which it reads the close is still dropped (Redis doesn't reply to a closing
      // client); the stranded-run reclaim recovers it.
      const closeOnAbort = () => blockingClient.disconnect();
      this.abortController.signal.addEventListener("abort", closeOnAbort);
      // Only a connection whose BLPOP returned goes back to the pool: after an error it may
      // still be blocked server-side.
      let reusable = false;
      let deadlinePassed = false;
      let blpopSettled = false;
      let deadlineTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

      const result = await this.#trace("popMessageFromWorkerQueue", async (span) => {
        span.setAttributes({
          ...queueAttributes,
          blockingPopTimeoutSeconds,
          blocking: true,
        });
        const blpop = blockingClient.blpop(...workerQueueKeys, blockingPopTimeoutSeconds).then(
          (popped) => {
            blpopSettled = true;
            // The deadline already returned empty, but Redis had popped a run: the socket stays
            // readable for a moment after disconnect(). Put the run back.
            if (deadlinePassed && popped) {
              void this.#requeueLateBlockingPop(popped, workerQueueKeys, queueAttributes);
              return null;
            }
            return popped;
          },
          (error) => {
            blpopSettled = true;
            // Shutting down: closeOnAbort closed the connection under the BLPOP. Or the deadline
            // below gave up on it.
            if (this.abortController.signal.aborted || deadlinePassed) return null;
            throw error;
          }
        );
        // No answer well past the BLPOP's own timeout: the link is dead. Close the connection and
        // return empty, like a timeout.
        const deadline = deadlineArmed
          ? new Promise<null>((resolve) => {
              // The global timer: this module's setTimeout is the promise one.
              deadlineTimer = globalThis.setTimeout(() => {
                // After an event-loop stall the reply can already be waiting in the socket, and
                // Node runs due timers before it reads sockets. Give up only after the next read.
                globalThis.setImmediate(() => {
                  if (blpopSettled) return;
                  deadlinePassed = true;
                  this._blockingPopDeadlines.add(1, { event: "passed" });
                  this.logger.warn(
                    "RunQueue blocking pop passed its deadline, closing connection",
                    {
                      ...queueAttributes,
                      blockingPopTimeoutSeconds,
                      deadlineMs,
                      service: this.name,
                    }
                  );
                  blockingClient.disconnect();
                  resolve(null);
                });
              }, deadlineMs);
            })
          : undefined;
        const popped = await (deadline ? Promise.race([blpop, deadline]) : blpop);
        clearTimeout(deadlineTimer);
        reusable = !deadlinePassed;
        if (!popped) {
          return;
        }

        const keyPrefix = this.redis.options.keyPrefix ?? "";
        const queueIndex = workerQueueKeys.findIndex((key) => keyPrefix + key === popped[0]);
        if (queueIndex === -1) {
          throw new Error("Worker queue pop returned an unexpected queue key");
        }
        span.setAttributes({
          workerQueue: workerQueues[queueIndex],
          workerQueueKey: workerQueueKeys[queueIndex],
        });
        return { messageKey: popped[1], queueIndex };
      }).finally(() => {
        clearTimeout(deadlineTimer);
        this.abortController.signal.removeEventListener("abort", closeOnAbort);
        this.#releaseBlockingDequeueClient(blockingClient, pooled && reusable);
      });

      if (!result) {
        return;
      }
      messageKey = result.messageKey;
      selectedQueueIndex = result.queueIndex;

      const lengths = await this.#trace("getWorkerQueueLength", async (span) => {
        span.setAttributes({
          ...queueAttributes,
          workerQueue: workerQueues[selectedQueueIndex],
          workerQueueKey: workerQueueKeys[selectedQueueIndex],
        });
        const results = await this.redis
          .pipeline(workerQueueKeys.map((key) => ["llen", key]))
          .exec();
        if (!results) {
          throw new Error("Worker queue length pipeline returned no results");
        }
        return results.map(([error, length]) => {
          if (error) throw error;
          return Number(length);
        });
      });
      workerQueueLength = lengths.reduce((total, length) => total + length, 0);
      selectedWorkerQueueLength = lengths[selectedQueueIndex]!;
    } else {
      const result = await this.#trace("popMessageFromWorkerQueue", async (span) => {
        span.setAttributes({ ...queueAttributes, blocking: false });
        const popped = await this.redis.dequeueMessageFromWorkerQueueNonBlocking(
          workerQueueKeys.length,
          ...workerQueueKeys
        );
        if (popped) {
          const queueIndex = Number(popped[2]) - 1;
          span.setAttributes({
            workerQueue: workerQueues[queueIndex],
            workerQueueKey: workerQueueKeys[queueIndex],
          });
        }
        return popped;
      });

      if (!result) {
        return;
      }

      messageKey = result[0];
      workerQueueLength = Number(result[1]);
      selectedQueueIndex = Number(result[2]) - 1;
      selectedWorkerQueueLength = Number(result[3]);
    }

    const workerQueue = workerQueues[selectedQueueIndex]!;
    const message = await this.#dequeueMessageFromKey(messageKey);
    if (!message) {
      this.logger.error("Failed to dequeue message from worker queue", {
        messageKey,
        workerQueue,
        workerQueueLength: selectedWorkerQueueLength,
        subscribedWorkerQueueLength: workerQueueLength,
        service: this.name,
      });
      return;
    }

    return {
      messageId: message.runId,
      messageScore: String(message.timestamp),
      message,
      workerQueue,
      workerQueueLength,
      selectedWorkerQueueLength,
    };
  }

  async #callAcknowledgeMessage({
    message,
    removeFromWorkerQueue,
    skipDequeueProcessing,
  }: {
    message: OutputPayload;
    removeFromWorkerQueue?: boolean;
    skipDequeueProcessing?: boolean;
  }) {
    const messageId = message.runId;
    const messageKey = this.keys.messageKey(message.orgId, messageId);
    const messageQueue = message.queue;
    const queueCurrentConcurrencyKey = this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue);
    const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(message.queue);
    const queueCurrentDequeuedKey = this.keys.queueCurrentDequeuedKeyFromQueue(message.queue);
    const envCurrentDequeuedKey = this.keys.envCurrentDequeuedKeyFromQueue(message.queue);
    const envQueueKey = this.keys.envQueueKeyFromQueue(message.queue);
    const masterQueueKey = this.keys.masterQueueKeyForEnvironment(
      message.environmentId,
      this.shardCount
    );
    const workerQueue = this.#getWorkerQueueFromMessage(message);
    const workerQueueKey = this.keys.workerQueueKey(workerQueue);
    const messageKeyValue = this.keys.messageKey(message.orgId, messageId);

    this.logger.debug("Calling acknowledgeMessage", {
      messageKey,
      messageQueue,
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      envQueueKey,
      messageId,
      masterQueueKey,
      workerQueue,
      workerQueueKey,
      removeFromWorkerQueue,
      messageKeyValue,
      service: this.name,
    });

    if (message.concurrencyKey) {
      const ckIndexKey = this.keys.ckIndexKeyFromQueue(message.queue);
      const ckWildcardName = this.keys.toCkWildcard(message.queue);
      const lengthCounterKey = this.keys.queueLengthCounterKeyFromQueue(message.queue);
      const runningCounterKey = this.keys.queueRunningCounterKeyFromQueue(message.queue);

      return this.#gateCommand("acknowledgeMessageCkTracked", undefined, !skipDequeueProcessing)(
        masterQueueKey,
        messageKey,
        messageQueue,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        workerQueueKey,
        ckIndexKey,
        lengthCounterKey,
        runningCounterKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(messageQueue),
        messageId,
        messageQueue,
        messageKeyValue,
        removeFromWorkerQueue ? "1" : "0",
        ckWildcardName,
        this.options.redis.keyPrefix ?? ""
      );
    }

    return this.#gateCommand("acknowledgeMessage", undefined, !skipDequeueProcessing)(
      masterQueueKey,
      messageKey,
      messageQueue,
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      envQueueKey,
      workerQueueKey,
      this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
      messageId,
      messageQueue,
      messageKeyValue,
      removeFromWorkerQueue ? "1" : "0",
      this.options.redis.keyPrefix ?? ""
    );
  }

  async #callClearMessageFromConcurrencySets({
    runId,
    orgId,
    queue,
    concurrencyKey,
    env,
  }: {
    runId: string;
    orgId: string;
    queue: string;
    concurrencyKey?: string;
    env: RunQueueKeyProducerEnvironment;
  }) {
    const messageId = runId;
    const messageKey = this.keys.messageKey(orgId, messageId);
    /**
     * Callers pass the bare TaskRun queue name plus its concurrencyKey; the run's
     * slots live on the ck variant. Both variants mirror the per-base-queue group
     * set (keyed and keyless admits populate it); the tracked clear additionally
     * maintains the counters that only keyed queues keep.
     */
    const fullQueue = concurrencyKey ? this.keys.queueKey(env, queue, concurrencyKey) : queue;
    const queueCurrentConcurrencyKey = this.keys.queueCurrentConcurrencyKey(
      env,
      queue,
      concurrencyKey
    );
    const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKey(env);
    const queueCurrentDequeuedKey = this.keys.queueCurrentDequeuedKey(env, queue, concurrencyKey);
    const envCurrentDequeuedKey = this.keys.envCurrentDequeuedKey(env);

    this.logger.debug("Calling clearMessageFromConcurrencySets", {
      messageKey,
      queue,
      env,
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      messageId,
      service: this.name,
    });

    if (fullQueue.includes(":ck:")) {
      return this.#gateCommand("clearMessageFromConcurrencySetsTracked")(
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        this.keys.queueRunningCounterKeyFromQueue(fullQueue),
        this.keys.ckIndexKeyFromQueue(fullQueue),
        this.keys.queueGroupConcurrencyKeyFromQueue(fullQueue),
        messageKey,
        messageId,
        this.options.redis.keyPrefix ?? "",
        String(this.counterTtlSeconds)
      );
    }

    return this.#gateCommand("clearMessageFromConcurrencySets")(
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      messageKey,
      this.keys.queueGroupConcurrencyKey(env, queue),
      messageId,
      this.options.redis.keyPrefix ?? ""
    );
  }

  async #callNackMessage({
    message,
    retryAt,
    skipDequeueProcessing,
  }: {
    message: OutputPayload;
    retryAt?: number;
    skipDequeueProcessing?: boolean;
  }) {
    const messageId = message.runId;
    const messageKey = this.keys.messageKey(message.orgId, message.runId);
    const messageQueue = message.queue;
    const queueCurrentConcurrencyKey = this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue);
    const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(message.queue);
    const queueCurrentDequeuedKey = this.keys.queueCurrentDequeuedKeyFromQueue(message.queue);
    const envCurrentDequeuedKey = this.keys.envCurrentDequeuedKeyFromQueue(message.queue);
    const envQueueKey = this.keys.envQueueKeyFromQueue(message.queue);
    const masterQueueKey = this.keys.masterQueueKeyForEnvironment(
      message.environmentId,
      this.shardCount
    );

    const nextRetryDelay = calculateNextRetryDelay(this.retryOptions, message.attempt);
    const messageScore = retryAt ?? (nextRetryDelay ? Date.now() + nextRetryDelay : Date.now());

    this.logger.debug("Calling nackMessage", {
      messageKey,
      messageQueue,
      masterQueueKey,
      queueCurrentConcurrencyKey,
      envCurrentConcurrencyKey,
      queueCurrentDequeuedKey,
      envCurrentDequeuedKey,
      envQueueKey,
      messageId,
      messageScore,
      attempt: message.attempt,
      service: this.name,
    });

    if (message.concurrencyKey) {
      const ckIndexKey = this.keys.ckIndexKeyFromQueue(message.queue);
      const ckWildcardName = this.keys.toCkWildcard(message.queue);
      const lengthCounterKey = this.keys.queueLengthCounterKeyFromQueue(message.queue);
      const runningCounterKey = this.keys.queueRunningCounterKeyFromQueue(message.queue);

      await this.#gateCommand("nackMessageCkTracked", undefined, !skipDequeueProcessing)(
        //keys
        masterQueueKey,
        messageKey,
        messageQueue,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        ckIndexKey,
        lengthCounterKey,
        runningCounterKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(messageQueue),
        //args
        messageId,
        messageQueue,
        JSON.stringify(message),
        String(messageScore),
        ckWildcardName,
        this.options.redis.keyPrefix ?? "",
        String(this.counterTtlSeconds)
      );
    } else {
      await this.#gateCommand("nackMessage", undefined, !skipDequeueProcessing)(
        //keys
        masterQueueKey,
        messageKey,
        messageQueue,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
        //args
        messageId,
        messageQueue,
        JSON.stringify(message),
        String(messageScore),
        this.options.redis.keyPrefix ?? ""
      );
    }
  }

  async #callMoveToDeadLetterQueue({
    message,
    skipDequeueProcessing,
  }: {
    message: OutputPayload;
    skipDequeueProcessing?: boolean;
  }) {
    const messageId = message.runId;
    const messageKey = this.keys.messageKey(message.orgId, message.runId);
    const messageQueue = message.queue;
    const queueCurrentConcurrencyKey = this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue);
    const envCurrentConcurrencyKey = this.keys.envCurrentConcurrencyKeyFromQueue(message.queue);
    const queueCurrentDequeuedKey = this.keys.queueCurrentDequeuedKeyFromQueue(message.queue);
    const envCurrentDequeuedKey = this.keys.envCurrentDequeuedKeyFromQueue(message.queue);
    const envQueueKey = this.keys.envQueueKeyFromQueue(message.queue);
    const deadLetterQueueKey = this.keys.deadLetterQueueKeyFromQueue(message.queue);
    const masterQueueKey = this.keys.masterQueueKeyForEnvironment(
      message.environmentId,
      this.shardCount
    );

    if (message.concurrencyKey) {
      const ckIndexKey = this.keys.ckIndexKeyFromQueue(message.queue);
      const ckWildcardName = this.keys.toCkWildcard(message.queue);
      const lengthCounterKey = this.keys.queueLengthCounterKeyFromQueue(message.queue);
      const runningCounterKey = this.keys.queueRunningCounterKeyFromQueue(message.queue);

      await this.#gateCommand("moveToDeadLetterQueueCkTracked", undefined, !skipDequeueProcessing)(
        masterQueueKey,
        messageKey,
        messageQueue,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        deadLetterQueueKey,
        ckIndexKey,
        lengthCounterKey,
        runningCounterKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(messageQueue),
        messageId,
        messageQueue,
        ckWildcardName,
        this.options.redis.keyPrefix ?? ""
      );
    } else {
      await this.#gateCommand("moveToDeadLetterQueue", undefined, !skipDequeueProcessing)(
        masterQueueKey,
        messageKey,
        messageQueue,
        queueCurrentConcurrencyKey,
        envCurrentConcurrencyKey,
        queueCurrentDequeuedKey,
        envCurrentDequeuedKey,
        envQueueKey,
        deadLetterQueueKey,
        this.keys.queueGroupConcurrencyKeyFromQueue(message.queue),
        messageId,
        messageQueue,
        this.options.redis.keyPrefix ?? ""
      );
    }
  }

  #callUpdateEnvironmentConcurrencyLimits({
    envConcurrencyLimitKey,
    envConcurrencyLimit,
    envConcurrencyLimitBurstFactorKey,
    envConcurrencyLimitBurstFactor,
  }: {
    envConcurrencyLimitKey: string;
    envConcurrencyLimit: number;
    envConcurrencyLimitBurstFactorKey: string;
    envConcurrencyLimitBurstFactor: string;
  }) {
    return this.redis.updateEnvironmentConcurrencyLimits(
      envConcurrencyLimitKey,
      envConcurrencyLimitBurstFactorKey,
      String(envConcurrencyLimit),
      envConcurrencyLimitBurstFactor
    );
  }

  #getWorkerQueueFromMessage(message: OutputPayload): string {
    return this.workerQueueResolver.getWorkerQueueFromMessage(message);
  }

  /**
   * An idle pooled connection, or a new one. Only a `ready` connection idle for less than
   * MAX_IDLE_BLOCKING_DEQUEUE_CLIENT_MS is reused: one that is reconnecting would queue the BLPOP
   * until it reconnects and stall the pop.
   */
  #acquireBlockingDequeueClient(pooled: boolean, poolingEnabled: boolean): Redis {
    if (!poolingEnabled) {
      // Pooling switched off, or the deadline it needs: close what is left.
      this.#discardIdleBlockingDequeueClients("pool_off");
    } else if (pooled) {
      this.#discardStaleBlockingDequeueClients();
      let entry: { client: Redis } | undefined;
      while ((entry = this.#idleBlockingDequeueClients.pop())) {
        if (entry.client.status === "ready") {
          this._blockingPopConnections.add(1, { connection: "reused", pooled });
          return entry.client;
        }
        entry.client.disconnect();
        this._blockingPopDiscards.add(1, { reason: "not_ready" });
      }
    }
    // Pooling off, no idle connection, or this pop has no deadline (see deadlineArmed).
    this._blockingPopConnections.add(1, { connection: "new", pooled });
    return this.#createBlockingDequeueClient();
  }

  #reapIdleBlockingDequeueClients() {
    if (!this.#blockingPopPoolEnabled() || !this.#blockingPopDeadlineEnabled()) {
      this.#discardIdleBlockingDequeueClients("pool_off");
    } else {
      this.#discardStaleBlockingDequeueClients();
    }
  }

  #discardIdleBlockingDequeueClients(reason: string) {
    const idle = this.#idleBlockingDequeueClients.splice(0);
    for (const { client } of idle) client.disconnect();
    if (idle.length > 0) this._blockingPopDiscards.add(idle.length, { reason });
  }

  #discardStaleBlockingDequeueClients() {
    const idle = this.#idleBlockingDequeueClients;
    const staleBefore = Date.now() - MAX_IDLE_BLOCKING_DEQUEUE_CLIENT_MS;
    let stale = 0;
    while (idle.length > 0 && idle[0]!.idleSince < staleBefore) {
      idle.shift()!.client.disconnect();
      stale++;
    }
    if (stale > 0) this._blockingPopDiscards.add(stale, { reason: "stale" });
  }

  /**
   * A BLPOP reply that came after its pop's deadline: Redis took the run off its worker queue, but
   * the pop already returned empty. Push it back to the head, where BLPOP took it from, on
   * this.redis (no new connection needed). The script's token keeps a resend from queueing it twice.
   */
  async #requeueLateBlockingPop(
    popped: [string, string],
    workerQueueKeys: string[],
    queueAttributes: Record<string, unknown>
  ) {
    const [queueKey, messageKey] = popped;
    const keyPrefix = this.redis.options.keyPrefix ?? "";
    const workerQueueKey = workerQueueKeys.find((key) => keyPrefix + key === queueKey);
    const [error, result] = await tryCatch(
      workerQueueKey
        ? (this.redis.eval(
            REQUEUE_LATE_BLOCKING_POP_LUA,
            3,
            workerQueueKey,
            `${workerQueueKey}:lateRequeue:${nanoid()}`,
            messageKey,
            messageKey,
            LATE_REQUEUE_TOKEN_TTL_SECONDS
          ) as Promise<number>)
        : Promise.reject(new Error("Worker queue pop returned an unexpected queue key"))
    );
    const attributes = { ...queueAttributes, queueKey, messageKey, service: this.name };
    if (error) {
      // Left to the stranded-run reclaim.
      this._blockingPopDeadlines.add(1, { event: "late_reply_lost" });
      this.logger.error("RunQueue could not requeue a run popped after its pop's deadline", {
        ...attributes,
        error,
      });
    } else if (result === -1) {
      this._blockingPopDeadlines.add(1, { event: "late_reply_message_gone" });
      this.logger.info(
        "RunQueue skipped requeueing a late-popped run whose message is gone",
        attributes
      );
    } else {
      this._blockingPopDeadlines.add(1, { event: "late_reply_requeued" });
      this.logger.warn("RunQueue requeued a run popped after its pop's deadline", attributes);
    }
  }

  #createBlockingDequeueClient(): Redis {
    // Skip the INFO that ioredis sends on connect: a pop on a new connection doesn't wait for it.
    const client = this.redis.duplicate({ enableReadyCheck: false });
    // Once per connection: a connection retrying through an outage errors on every attempt.
    let errorLogged = false;
    client.on("error", (error) => {
      if (errorLogged) return;
      errorLogged = true;
      this.logger.warn("RunQueue blocking dequeue client error", { error, service: this.name });
    });
    // A pooled connection that drops leaves the pool instead of reconnecting in the background.
    client.on("close", () => {
      const index = this.#idleBlockingDequeueClients.findIndex((entry) => entry.client === client);
      if (index !== -1) {
        this.#idleBlockingDequeueClients.splice(index, 1);
        client.disconnect();
        this._blockingPopDiscards.add(1, { reason: "closed" });
      }
    });
    return client;
  }

  #releaseBlockingDequeueClient(client: Redis, reusable: boolean) {
    const poolFull =
      this.#idleBlockingDequeueClients.length >= this.#maxIdleBlockingDequeueClients();
    if (
      reusable &&
      client.status === "ready" &&
      !this.abortController.signal.aborted &&
      !poolFull
    ) {
      this.#idleBlockingDequeueClients.push({ client, idleSince: Date.now() });
      return;
    }
    if (reusable && poolFull) {
      this._blockingPopDiscards.add(1, { reason: "pool_full" });
    }
    client.quit().catch(() => client.disconnect());
  }

  #maxIdleBlockingDequeueClients(): number {
    const configured = this.options.blockingPopPoolMaxIdle?.();
    if (configured === undefined || !Number.isFinite(configured)) {
      return DEFAULT_MAX_IDLE_BLOCKING_DEQUEUE_CLIENTS;
    }
    return Math.min(MAX_IDLE_BLOCKING_DEQUEUE_CLIENTS_LIMIT, Math.max(0, Math.floor(configured)));
  }

  #blockingPopPoolEnabled(): boolean {
    return this.options.blockingPopPoolEnabled?.() === true;
  }

  #blockingPopDeadlineEnabled(): boolean {
    return this.options.blockingPopDeadlineEnabled?.() === true;
  }

  // Call this every 10 minutes
  private async scanConcurrencySets() {
    if (this.abortController.signal.aborted) {
      this.logger.info("Abort signal received, skipping concurrency scan");

      return;
    }

    this.logger.debug("Scanning concurrency sets for completed runs");

    const sweep: ConcurrencySweep = { sequence: ++this._concurrencySweepSequence };

    const stats = {
      streamCallbacks: 0,
      processedKeys: 0,
    };

    const { promise, resolve, reject } = promiseWithResolvers<typeof stats>();
    // "end" can fire while the last page is still being processed; finish it first.
    let processing: Promise<void> = Promise.resolve();

    const { stream, redis } = this.currentConcurrencyScanStream(
      boundedInt(this.options.concurrencySweeper?.scanCount, 1000, 1, 10_000),
      () => {
        void processing.then(() => {
          this.logger.debug("Concurrency scan stream closed", { stats });

          resolve(stats);
        });
      },
      (error) => {
        this.logger.error("Concurrency scan stream error", {
          stats,
          error: {
            name: error.name,
            message: error.message,
            stack: error.stack,
          },
        });

        reject(error);
      }
    );

    stream.on("data", async (keys: string[]) => {
      if (!keys || keys.length === 0) {
        return;
      }

      stream.pause();

      if (this.abortController.signal.aborted) {
        sweep.incomplete = true;
        stream.destroy();
        return;
      }

      stats.streamCallbacks++;

      const uniqueKeys = Array.from(new Set<string>(keys)).map((key) =>
        key.replace(redis.options.keyPrefix ?? "", "")
      );

      if (uniqueKeys.length === 0) {
        stream.resume();
        return;
      }

      this.logger.debug("Processing concurrency keys from stream", {
        keys: uniqueKeys,
      });

      stats.processedKeys += uniqueKeys.length;

      // A full SCAN page can hold hundreds of matches; cap the fan-out so the per-set callback
      // (a DB query in the engine) doesn't burst.
      processing = (async () => {
        for (let i = 0; i < uniqueKeys.length; i += SWEEPER_SET_CONCURRENCY) {
          const results = await Promise.allSettled(
            uniqueKeys
              .slice(i, i + SWEEPER_SET_CONCURRENCY)
              .map((key) => this.processConcurrencySet(key, sweep))
          );
          if (results.some((result) => result.status === "rejected")) {
            sweep.incomplete = true;
          }
        }
      })().finally(() => {
        stream.resume();
      });

      await processing;
    });

    const result = await promise;

    const onSweepComplete = this.options.concurrencySweeper?.onSweepComplete;
    if (onSweepComplete) {
      const [error] = await tryCatch(onSweepComplete(sweep));
      if (error) {
        this.logger.error("Concurrency sweep completion handler failed", { error });
      }
    }

    return result;
  }

  private async processConcurrencySet(concurrencyKey: string, sweep: ConcurrencySweep) {
    const stream = this.redis.sscanStream(concurrencyKey, {
      count: 100,
    });

    const { promise, resolve, reject } = promiseWithResolvers<void>();
    // Same as the SCAN page level: "end" can fire while the last SSCAN page is in flight.
    let processing: Promise<void> = Promise.resolve();

    stream.on("end", () => {
      void processing.then(() => resolve());
    });

    stream.on("error", (error) => {
      this.logger.error("Error in sscanStream for concurrency set", {
        concurrencyKey,
        error,
      });

      reject(error);
    });

    const processPage = async (runIds: string[]) => {
      stream.pause();

      if (this.abortController.signal.aborted) {
        sweep.incomplete = true;
        stream.destroy();
        return;
      }

      if (!runIds || runIds.length === 0) {
        stream.resume();
        return;
      }

      const deduplicatedRunIds = Array.from(new Set(runIds));

      const [processError] = await tryCatch(
        this.processCurrentConcurrencyRunIds(concurrencyKey, deduplicatedRunIds, sweep)
      );

      if (processError) {
        sweep.incomplete = true;
        this.logger.error("Error processing concurrency set", {
          concurrencyKey,
          runIds,
          error: processError,
        });
      }

      stream.resume();
    };

    stream.on("data", (runIds: string[]) => {
      processing = processPage(runIds);
    });

    return promise;
  }

  private async processCurrentConcurrencyRunIds(
    concurrencyKey: string,
    runIds: string[],
    sweep: ConcurrencySweep
  ) {
    this.logger.debug("Processing concurrency set with runs", {
      concurrencyKey,
      runIds: runIds.slice(0, 5),
      runIdsLength: runIds.length,
    });

    // Call the callback to determine which runs are completed
    const completedRuns = await this.options.concurrencySweeper?.callback(runIds, sweep);

    if (!completedRuns) {
      this.logger.debug("No completed runs found in concurrency set", { concurrencyKey });
      return;
    }

    if (completedRuns.length === 0) {
      this.logger.debug("No completed runs found in concurrency set", { concurrencyKey });
      return;
    }

    this.logger.info("Found completed runs to mark for ack", {
      concurrencyKey,
      completedRunIds: completedRuns.map((r) => r.id).slice(0, 5),
      completedRunIdsLength: completedRuns.length,
    });

    // Mark the completed runs for acknowledgment
    await this.markRunsForAck(completedRuns);
  }

  private async markRunsForAck(
    completedRuns: Array<{ id: string; orgId: string; environmentId: string }>
  ) {
    const markedForAckKey = this.keys.markedForAckV2Key();

    // Prepare arguments: alternating score, `orgId:environmentId:messageId` pairs
    const args: Array<number | string> = [];
    for (const run of completedRuns) {
      this.logger.info("Marking run for acknowledgment", {
        orgId: run.orgId,
        environmentId: run.environmentId,
        runId: run.id,
      });

      args.push(Date.now());
      args.push(`${run.orgId}:${run.environmentId}:${run.id}`);
    }

    const count = await this.redis.zadd(markedForAckKey, ...args);

    this.logger.info("Marked runs for acknowledgment", {
      markedForAckKey,
      count,
    });
  }

  // Call this every 5 minutes
  private async processMarkedRuns() {
    if (this.abortController.signal.aborted) {
      return;
    }

    try {
      // Entries now go to the v2 key, as `orgId:environmentId:messageId`. The legacy key holds
      // `orgId:messageId` entries written before that, and is drained until it is empty.
      const markedForAckKey = this.keys.markedForAckV2Key();
      const legacyMarkedForAckKey = this.keys.markedForAckKey();
      // Each read removes the entries it returns, so a batch one read took is acked even when the
      // other read fails. A failed key is logged and left for the next scheduled pass.
      const reads = await Promise.allSettled([
        this.redis.getMarkedRunsForAck(markedForAckKey, "100"),
        this.redis.getMarkedRunsForAck(legacyMarkedForAckKey, "100"),
      ]);
      const [results, legacyResults] = reads.map((read, index) => {
        if (read.status === "fulfilled") return read.value;
        this.logger.error("Failed to read marked runs for ack", {
          key: index === 0 ? markedForAckKey : legacyMarkedForAckKey,
          error: read.reason,
        });
        return [];
      });
      const readFailed = reads.some((read) => read.status === "rejected");

      if (results.length === 0 && legacyResults.length === 0) {
        return;
      }

      const markedRuns: MarkedRun[] = [];

      // The script splits each entry at its first colon and returns
      // [orgId1, rest1, score1, orgId2, rest2, score2, ...]. In the v2 key the rest is
      // `environmentId:messageId`.
      for (let i = 0; i < results.length; i += 3) {
        const rest = results[i + 1];
        const colonIndex = rest.indexOf(":");
        if (colonIndex === -1) {
          this.logger.error("Dropping a marked run without an environment id", {
            orgId: results[i],
            entry: rest,
          });
          continue;
        }
        markedRuns.push({
          orgId: results[i],
          environmentId: rest.slice(0, colonIndex),
          messageId: rest.slice(colonIndex + 1),
          score: Number(results[i + 2]),
        });
      }

      for (let i = 0; i < legacyResults.length; i += 3) {
        markedRuns.push({
          orgId: legacyResults[i],
          messageId: legacyResults[i + 1],
          score: Number(legacyResults[i + 2]),
        });
      }

      this.logger.debug(`Processing ${markedRuns.length} marked runs for acknowledgment`, {
        markedRuns: markedRuns, // Log first 3 for debugging
      });

      for (const run of markedRuns) {
        const [processError] = await tryCatch(this.processMarkedRun(run));

        if (processError) {
          this.logger.error("Error processing marked run", {
            error: processError,
            orgId: run.orgId,
            messageId: run.messageId,
          });
        }
      }

      const [remaining, legacyRemaining] = await Promise.all([
        this.redis.zcard(markedForAckKey),
        this.redis.zcard(legacyMarkedForAckKey),
      ]);
      // Don't loop on a key that fails to read; the next scheduled pass tries it again.
      const shouldProcessMoreRuns = !readFailed && remaining + legacyRemaining > 0;

      if (shouldProcessMoreRuns) {
        await setTimeout(1000);
        await this.processMarkedRuns();
      }
    } catch (error) {
      this.logger.error("Error processing marked runs", { error });
    }
  }

  async processMarkedRun(run: MarkedRun) {
    this.logger.info("Acknowledging marked run", {
      orgId: run.orgId,
      environmentId: run.environmentId,
      messageId: run.messageId,
    });

    let environmentId = run.environmentId;
    if (!environmentId) {
      // A legacy entry: take the environment from the message. No message means nothing to ack.
      const message = await this.readMessageFromKey(this.keys.messageKey(run.orgId, run.messageId));
      if (!message) {
        return;
      }
      environmentId = message.environmentId;
    }

    await this.acknowledgeMessage(
      { orgId: run.orgId, environmentId, messageId: run.messageId },
      { skipDequeueProcessing: true, removeFromWorkerQueue: false }
    );
  }

  /**
   * Reports whether a run is stranded: its message exists and holds a slot on its queue, but is on
   * neither the queue nor its worker queue. A dequeue that fails after popping the run (the process
   * dies, Redis refuses a write) leaves it like this, and nothing else requeues it.
   *
   * A healthy dequeue looks the same between its pop and taking the run lock, so the first sighting
   * only records the run as a suspect. It is confirmed once it is still stranded `confirmAfterMs`
   * later. A suspect is keyed by snapshot, so a later dequeue of the run starts a new sighting.
   */
  public async checkStrandedMessage({
    orgId,
    environmentId,
    messageId,
    snapshotId,
    confirmAfterMs,
  }: RunQueueMessageRef & {
    snapshotId: string;
    confirmAfterMs: number;
  }): Promise<"stranded" | "suspect" | "not_stranded" | "unknown"> {
    const message = await this.readMessage({ orgId, environmentId, messageId });
    if (!message) {
      return "not_stranded";
    }

    const messageKey = this.keys.messageKey(orgId, messageId);
    const now = Date.now();
    const [result, workerQueueLength] = await this.redis.checkStrandedMessage(
      messageKey,
      this.keys.queueCurrentConcurrencyKeyFromQueue(message.queue),
      message.queue,
      this.keys.workerQueueKey(this.#getWorkerQueueFromMessage(message)),
      this.keys.strandedSuspectsKey(),
      this.keys.workerQueueKey(
        message.version === "2" ? message.workerQueue : this.#getWorkerQueueFromMessage(message)
      ),
      messageId,
      messageKey,
      `${messageId}:${snapshotId}`,
      String(now),
      String(confirmAfterMs),
      String(STRANDED_SUSPECT_RETENTION_MS),
      String(STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH)
    );

    switch (result) {
      case 1:
        return "suspect";
      case 2:
        return "stranded";
      case 3:
        this._strandedCheckUnknown.record(Number(workerQueueLength));
        return "unknown";
      default:
        return "not_stranded";
    }
  }

  /**
   * What a new sweep needs to budget its stranded-run checks, in one round trip: the run ids of the
   * oldest `limit` suspects (seen stranded once, not yet confirmed; the oldest are closest to
   * confirmation), and the candidate count of the last completed sweep on any process, if known.
   */
  public async readStrandedSweepState(
    limit: number
  ): Promise<{ suspects: Map<string, string>; lastSweepCandidates: number | undefined }> {
    const results = await this.redis
      .pipeline()
      .zremrangebyscore(
        this.keys.strandedSuspectsKey(),
        "-inf",
        Date.now() - STRANDED_SUSPECT_RETENTION_MS
      )
      .zrangebyscore(this.keys.strandedSuspectsKey(), "-inf", "+inf", "LIMIT", 0, limit)
      .get(this.keys.strandedSweepCandidatesKey())
      .exec();
    if (!results) {
      throw new Error("Stranded sweep state pipeline returned no results");
    }
    const [[expireError], [suspectsError, members], [countError, count]] = results as [
      [Error | null, number],
      [Error | null, string[]],
      [Error | null, string | null],
    ];
    if (expireError) throw expireError;
    if (suspectsError) throw suspectsError;
    if (countError) throw countError;

    const lastSweepCandidates = count === null ? undefined : Number(count);
    return {
      // Members are `${runId}:${snapshotId}`; keyed by run id.
      suspects: new Map(members.map((member) => [member.slice(0, member.indexOf(":")), member])),
      lastSweepCandidates: Number.isFinite(lastSweepCandidates) ? lastSweepCandidates : undefined,
    };
  }

  /** Records a completed sweep's stranded-run candidate count, for the next sweep on any process. */
  public async recordStrandedSweepCandidates(candidates: number): Promise<void> {
    await this.redis.set(
      this.keys.strandedSweepCandidatesKey(),
      String(candidates),
      "EX",
      STRANDED_SWEEP_CANDIDATES_TTL_SECONDS
    );
  }

  /** Forgets a stranded-run suspect, once the run has been requeued. */
  public async clearStrandedSuspect(messageId: string, snapshotId: string) {
    await this.redis.zrem(this.keys.strandedSuspectsKey(), `${messageId}:${snapshotId}`);
  }

  /** Forgets stranded-run suspects by member (`${runId}:${snapshotId}`), as read by `readStrandedSweepState`. */
  public async clearStrandedSuspectMembers(members: string[]) {
    if (members.length === 0) return;
    await this.redis.zrem(this.keys.strandedSuspectsKey(), ...members);
  }

  async #dequeueMessageFromKey(messageKey: string) {
    return this.#trace("dequeueMessageFromKey", async (span) => {
      span.setAttributes({
        messageKey,
      });

      const rawMessage = await this.redis.dequeueMessageFromKeyTracked(
        messageKey,
        this.options.redis.keyPrefix ?? "",
        String(this.counterTtlSeconds)
      );

      if (!rawMessage) {
        span.setAttribute("result", "NO_MESSAGE");

        return;
      }

      const [error, message] = parseRawMessage(rawMessage);

      if (error) {
        this.logger.error(`[${this.name}] Failed to parse message`, {
          messageKey,
          error,
          service: this.name,
          message: message ?? rawMessage,
        });
      }

      if (message) {
        span.setAttribute("result", "SUCCESS");
        span.setAttribute("messageId", message.runId);
      } else {
        span.setAttribute("result", "NO_MESSAGE");
      }

      return message;
    });
  }

  /**
   * Whether this call runs the gate-parking scripts. Read per call so the switch needs no
   * restart; while off, a call runs exactly the scripts and arguments it runs without parking.
   */
  #gateParkOn(): boolean {
    if (!this.gatePark) return false;
    try {
      return this.gatePark.active();
    } catch {
      return false;
    }
  }

  #gateParkMaxMs(): number | undefined {
    try {
      return this.gatePark?.maxMs();
    } catch {
      return undefined;
    }
  }

  /**
   * The command to call for a script that gate parking changes: its parking variant while on.
   * A parking release also schedules processing of the queues its wakes made due, unless
   * `processWoken` is false (the caller's skipDequeueProcessing), and returns what the base
   * script returns (nothing).
   */
  #gateCommand<K extends GateParkCommand>(
    name: K,
    parking = this.#gateParkOn(),
    processWoken = true
  ): Redis[K] {
    if (!parking) {
      return (this.redis[name] as (...args: unknown[]) => unknown).bind(this.redis) as Redis[K];
    }
    const command = (
      this.redis as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    )[`${name}${GATE_PARK_SUFFIX}`].bind(this.redis);
    if (!GATE_PARK_RELEASE_COMMANDS.has(name)) return command as unknown as Redis[K];
    return (async (...args: unknown[]) => {
      const woken = await command(...args);
      if (processWoken) await this.#processWokenQueues(woken);
      return null;
    }) as unknown as Redis[K];
  }

  /**
   * Schedules the debounced processing job for each queue a gate wake made due, as an ack does
   * for its own queue, so a key woken by a slot freed on another queue doesn't wait for the
   * master queue sweep. Best effort: a failure leaves the key to the sweep.
   */
  async #processWokenQueues(woken: unknown) {
    if (!Array.isArray(woken) || woken.length === 0) return;
    const availableAt = new Date(Date.now() + (this.options.processWorkerQueueDebounceMs ?? 500));
    for (const queueKey of woken) {
      if (typeof queueKey !== "string") continue;
      try {
        await this.worker.enqueueOnce({
          id: queueKey,
          job: "processQueueForWorkerQueue",
          payload: { queueKey, environmentId: this.keys.envIdFromQueue(queueKey) },
          availableAt,
        });
      } catch (error) {
        this.logger.error(`[${this.name}] Failed to schedule processing of a woken queue`, {
          error,
          queueKey,
        });
      }
    }
  }

  /**
   * Defines every script; with `park`, defines the gate-parking variant (named with
   * GATE_PARK_SUFFIX) of each script whose text parking changes, and only those.
   */
  #registerCommands(park: boolean) {
    const gatesLua = park ? QUEUE_GATES_PARK_LUA_HELPERS : QUEUE_GATES_LUA_HELPERS;
    const gateParts = park ? QUEUE_GATES_PARK_LUA_PARTS : QUEUE_GATES_LUA_PARTS;
    const parkLua = (lua: string) => (park ? lua : "");
    const parkVariants = new Set<string>();
    const defineCommand = (name: string, definition: { numberOfKeys?: number; lua: string }) => {
      if (!park) {
        this.#baseScripts.set(name, definition.lua);
        this.redis.defineCommand(name, definition);
      } else if (this.#baseScripts.get(name) !== definition.lua) {
        if (!(GATE_PARK_COMMANDS as readonly string[]).includes(name)) {
          throw new Error(`Gate parking changes ${name}, which is not in GATE_PARK_COMMANDS`);
        }
        this.redis.defineCommand(`${name}${GATE_PARK_SUFFIX}`, definition);
        parkVariants.add(name);
      }
    };
    defineCommand("migrateLegacyMasterQueues", {
      numberOfKeys: 1,
      lua: `
local masterQueueKey = KEYS[1]

local keyPrefix = ARGV[1]

for i = 2, #ARGV do
  local queueName = ARGV[i]
  local queueKey = keyPrefix .. queueName
  
  -- Rebalance the parent queues
  local earliestMessage = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')

  if #earliestMessage == 0 then
    redis.call('ZREM', masterQueueKey, queueName)
  else
    redis.call('ZADD', masterQueueKey, earliestMessage[2], queueName)
  end
end
      `,
    });

    // Enqueue message with optional fast path.
    //
    // Returns 1 (fast path: message pushed directly to worker queue) or 0 (slow path: message
    // added to queue sorted set, needs processQueueForWorkerQueue to move it later).
    //
    // Fast-path conditions (all must be true):
    //   1. enableFastPath == '1' (gated per WorkerInstanceGroup)
    //   2. No available messages in the queue (ZRANGEBYSCORE finds nothing with score <= now)
    //   3. Env concurrency has capacity (SCARD < limit * burstFactor)
    //   4. Queue concurrency has capacity (SCARD < min(queueLimit, envLimit))
    //
    // The fast path performs the same concurrency bookkeeping (SADD to currentConcurrency sets)
    // as dequeueMessagesFromQueue, so ack/nack/release work identically for both paths.
    //
    // When enableFastPath == '0', the script skips the fast-path check entirely and behaves
    // identically to the pre-fast-path version (with the addition of returning 0).
    defineCommand("enqueueMessage", {
      numberOfKeys: 14,
      lua: `
local masterQueueKey = KEYS[1]
local queueKey = KEYS[2]
local messageKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
-- Fast-path keys (KEYS 9-12)
local workerQueueKey = KEYS[9]
local queueConcurrencyLimitKey = KEYS[10]
local envConcurrencyLimitKey = KEYS[11]
local envConcurrencyLimitBurstFactorKey = KEYS[12]
-- Total-cap keys (KEYS 13-14)
local groupConcurrencyKey = KEYS[13]
local totalConcurrencyLimitKey = KEYS[14]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local queueName = ARGV[1]
local messageId = ARGV[2]
local messageData = ARGV[3]
local messageScore = ARGV[4]
-- Fast-path args (ARGV 5-9)
local messageKeyValue = ARGV[5]
local defaultEnvConcurrencyLimit = ARGV[6]
local defaultEnvConcurrencyBurstFactor = ARGV[7]
local currentTime = ARGV[8]
local enableFastPath = ARGV[9]
local keyPrefix = ARGV[10]
local gatesEnabled = ARGV[11] == '1'
local totalConcurrencyEnabled = ARGV[12] == '1'
local concurrencyKeyLimitsEnabled = ARGV[13] == '1'

${QUEUE_METRICS_GAUGE_PRELUDE}
${gatesLua}

-- Fast path: check if we can skip the queue and go directly to worker queue
if enableFastPath == '1' then
  local available = redis.call('ZRANGEBYSCORE', queueKey, '-inf', currentTime, 'LIMIT', 0, 1)
  if #available == 0 then
    local envCurrent = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
    local envLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
    local envBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
    local envLimitWithBurst = math.floor(envLimit * envBurstFactor)

    if envCurrent < envLimitWithBurst then
      local queueCurrent = tonumber(redis.call('SCARD', queueCurrentConcurrencyKey) or '0')
      local queueLimit = math.min(
        tonumber(redis.call('GET', queueConcurrencyLimitKey) or '1000000'),
        envLimit
      )

      if queueCurrent < queueLimit then
        -- Total-cap gate: a fast-path admit consumes a group slot, so it must
        -- respect the env-clamped total limit. At the cap we fall through to the
        -- slow path (the message queues; the dequeue gate holds it).
        local totalAllowsFastPath = true
        if totalConcurrencyEnabled then
          local rawTotalLimit = __totalLimitRaw()
          if rawTotalLimit then
            local totalLimit = math.min(tonumber(rawTotalLimit), envLimit)
            if tonumber(redis.call('SCARD', groupConcurrencyKey) or '0') >= totalLimit then
              totalAllowsFastPath = false
            end
          end
        end

        local gateMsg = nil
        local gatesAllowFastPath = true
        if gatesEnabled and string.find(messageData, '"gates"', 1, true) then
          local okDecode, decoded = pcall(cjson.decode, messageData)
          if okDecode and type(decoded) == 'table' and decoded.gates then
            gateMsg = decoded
            gatesAllowFastPath = __gatesHaveCapacity(keyPrefix, decoded, messageId, envLimit, nil, nil, concurrencyKeyLimitsEnabled)
          end
        end

        -- Push first, and take the slot only if the push succeeded: Redis keeps a script's
        -- earlier writes when a later command fails, so a refused push after the SADDs would
        -- leave the run holding a slot on no queue. A refused push falls through to the slow path.
        if totalAllowsFastPath and gatesAllowFastPath and type(redis.pcall('RPUSH', workerQueueKey, messageKeyValue)) == 'number' then
          redis.call('SET', messageKey, messageData)
          redis.call('SADD', queueCurrentConcurrencyKey, messageId)
          redis.call('SADD', envCurrentConcurrencyKey, messageId)
          if totalConcurrencyEnabled then
            redis.call('SADD', groupConcurrencyKey, messageId)
          end
          if gateMsg then
            __gatesAcquire(keyPrefix, gateMsg, messageId)
          end
${QUEUE_METRICS_ENQUEUE_FASTPATH_GAUGE_LUA}
          return __qmret(1)
        end
      end
    end
  end
end

-- Slow path: normal enqueue
-- Write the message to the message key
redis.call('SET', messageKey, messageData)

-- Add the message to the queue
local added = redis.call('ZADD', queueKey, messageScore, messageId)
if added == 1 then
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end

-- Add the message to the env queue
redis.call('ZADD', envQueueKey, messageScore, messageId)

-- Rebalance the parent queues
local earliestMessage = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')

if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, queueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], queueName)
end

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, messageData, messageId)
${QUEUE_METRICS_GAUGE_LUA}

return __qmret(0)
      `,
    });

    // Enqueue with TTL tracking. Same fast-path logic as enqueueMessage.
    // On fast path, the TTL sorted set is intentionally skipped — the expireRun worker job
    // (scheduled independently before enqueue) handles TTL expiry. This mirrors what
    // dequeueMessagesFromQueue does: it removes from the TTL set when dequeuing.
    defineCommand("enqueueMessageWithTtl", {
      numberOfKeys: 15,
      lua: `
local masterQueueKey = KEYS[1]
local queueKey = KEYS[2]
local messageKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local ttlQueueKey = KEYS[9]
-- Fast-path keys (KEYS 10-13)
local workerQueueKey = KEYS[10]
local queueConcurrencyLimitKey = KEYS[11]
local envConcurrencyLimitKey = KEYS[12]
local envConcurrencyLimitBurstFactorKey = KEYS[13]
-- Total-cap keys (KEYS 14-15)
local groupConcurrencyKey = KEYS[14]
local totalConcurrencyLimitKey = KEYS[15]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local queueName = ARGV[1]
local messageId = ARGV[2]
local messageData = ARGV[3]
local messageScore = ARGV[4]
local ttlMember = ARGV[5]
local ttlScore = ARGV[6]
-- Fast-path args (ARGV 7-11)
local messageKeyValue = ARGV[7]
local defaultEnvConcurrencyLimit = ARGV[8]
local defaultEnvConcurrencyBurstFactor = ARGV[9]
local currentTime = ARGV[10]
local enableFastPath = ARGV[11]
local keyPrefix = ARGV[12]
local gatesEnabled = ARGV[13] == '1'
local totalConcurrencyEnabled = ARGV[14] == '1'
local concurrencyKeyLimitsEnabled = ARGV[15] == '1'

${QUEUE_METRICS_GAUGE_PRELUDE}
${gatesLua}

-- Fast path: check if we can skip the queue and go directly to worker queue
if enableFastPath == '1' then
  local available = redis.call('ZRANGEBYSCORE', queueKey, '-inf', currentTime, 'LIMIT', 0, 1)
  if #available == 0 then
    local envCurrent = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
    local envLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
    local envBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
    local envLimitWithBurst = math.floor(envLimit * envBurstFactor)

    if envCurrent < envLimitWithBurst then
      local queueCurrent = tonumber(redis.call('SCARD', queueCurrentConcurrencyKey) or '0')
      local queueLimit = math.min(
        tonumber(redis.call('GET', queueConcurrencyLimitKey) or '1000000'),
        envLimit
      )

      if queueCurrent < queueLimit then
        -- Total-cap gate: a fast-path admit consumes a group slot, so it must
        -- respect the env-clamped total limit. At the cap we fall through to the
        -- slow path (the message queues; the dequeue gate holds it).
        local totalAllowsFastPath = true
        if totalConcurrencyEnabled then
          local rawTotalLimit = __totalLimitRaw()
          if rawTotalLimit then
            local totalLimit = math.min(tonumber(rawTotalLimit), envLimit)
            if tonumber(redis.call('SCARD', groupConcurrencyKey) or '0') >= totalLimit then
              totalAllowsFastPath = false
            end
          end
        end

        local gateMsg = nil
        local gatesAllowFastPath = true
        if gatesEnabled and string.find(messageData, '"gates"', 1, true) then
          local okDecode, decoded = pcall(cjson.decode, messageData)
          if okDecode and type(decoded) == 'table' and decoded.gates then
            gateMsg = decoded
            gatesAllowFastPath = __gatesHaveCapacity(keyPrefix, decoded, messageId, envLimit, nil, nil, concurrencyKeyLimitsEnabled)
          end
        end

        -- Push first, and take the slot only if the push succeeded: Redis keeps a script's
        -- earlier writes when a later command fails, so a refused push after the SADDs would
        -- leave the run holding a slot on no queue. A refused push falls through to the slow path.
        if totalAllowsFastPath and gatesAllowFastPath and type(redis.pcall('RPUSH', workerQueueKey, messageKeyValue)) == 'number' then
          redis.call('SET', messageKey, messageData)
          redis.call('SADD', queueCurrentConcurrencyKey, messageId)
          redis.call('SADD', envCurrentConcurrencyKey, messageId)
          if totalConcurrencyEnabled then
            redis.call('SADD', groupConcurrencyKey, messageId)
          end
          if gateMsg then
            __gatesAcquire(keyPrefix, gateMsg, messageId)
          end
${QUEUE_METRICS_ENQUEUE_FASTPATH_GAUGE_LUA}
        -- Skip TTL sorted set: the expireRun worker job handles TTL expiry independently
          return __qmret(1)
        end
      end
    end
  end
end

-- Slow path: normal enqueue
-- Write the message to the message key
redis.call('SET', messageKey, messageData)

-- Add the message to the queue
local added = redis.call('ZADD', queueKey, messageScore, messageId)
if added == 1 then
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end

-- Add the message to the env queue
redis.call('ZADD', envQueueKey, messageScore, messageId)

-- Add to TTL sorted set
redis.call('ZADD', ttlQueueKey, ttlScore, ttlMember)

-- Rebalance the parent queues
local earliestMessage = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')

if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, queueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], queueName)
end

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, messageData, messageId)
${QUEUE_METRICS_GAUGE_LUA}

return __qmret(0)
      `,
    });

    // CK-aware enqueue: adds to the CK index + master queue with a :ck:* member, with the
    // same fast path as enqueueMessage. These also maintain a per-base-queue `lengthCounter` so the trigger-time queue-length
    // cap and the dashboard's "Queued" column can see the true aggregate across all
    // CK variants. The counter is lazy-initialized inside the script the first time
    // a CK enqueue touches a base queue by summing ZCARDs across the existing
    // ckIndex variants + the base queue zset. The runningCounter is touched in the
    // *Tracked variants of dequeueMessageFromKey and the ack/nack/dlq/release/clear
    // scripts.
    defineCommand("enqueueMessageCkTracked", {
      numberOfKeys: 17,
      lua: ckEnqueueLua(gatesLua, park),
    });

    defineCommand("enqueueMessageWithTtlCkTracked", {
      numberOfKeys: 18,
      lua: ckEnqueueWithTtlLua(gatesLua, park),
    });

    // Expire TTL runs - atomically removes from TTL set, acknowledges from normal queue, and enqueues to TTL worker
    defineCommand("expireTtlRuns", {
      numberOfKeys: 1,
      lua: `
local ttlQueueKey = KEYS[1]
local keyPrefix = ARGV[1]
local currentTime = tonumber(ARGV[2])
local batchSize = tonumber(ARGV[3])
local shardCount = tonumber(ARGV[4])
local workerQueueKey = ARGV[5]
local workerItemsKey = ARGV[6]
local visibilityTimeoutMs = tonumber(ARGV[7])

-- Get expired runs from TTL sorted set (score <= currentTime)
local expiredMembers = redis.call('ZRANGEBYSCORE', ttlQueueKey, '-inf', currentTime, 'LIMIT', 0, batchSize)

if #expiredMembers == 0 then
  return {}
end

local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local results = {}

for i, member in ipairs(expiredMembers) do
  -- Parse member format: "queueKey|runId|orgId"
  local pipePos1 = string.find(member, "|", 1, true)
  if pipePos1 then
    local pipePos2 = string.find(member, "|", pipePos1 + 1, true)
    if pipePos2 then
      local rawQueueKey = string.sub(member, 1, pipePos1 - 1)
      local runId = string.sub(member, pipePos1 + 1, pipePos2 - 1)
      local orgId = string.sub(member, pipePos2 + 1)

      -- Prefix the queue key so it matches the actual Redis keys
      local queueKey = keyPrefix .. rawQueueKey

      -- Remove from TTL set
      redis.call('ZREM', ttlQueueKey, member)

      -- Construct keys for acknowledging the run from normal queue
      -- Extract org from rawQueueKey: {org:orgId}:proj:...
      local orgKeyStart = string.find(rawQueueKey, "{org:", 1, true)
      local orgKeyEnd = string.find(rawQueueKey, "}", orgKeyStart, true)
      local orgFromQueue = string.sub(rawQueueKey, orgKeyStart + 5, orgKeyEnd - 1)

      local messageKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:message:" .. runId

      -- Read the message's versioned snapshotRoute BEFORE deleting it, so the TTL worker resolves each
      -- run's residency from the route the birth stamped (no per-run durable lookup on the worker side).
      local snapshotRoute = nil
      local rawMessage = redis.call('GET', messageKey)
      if rawMessage then
        local ok, decoded = pcall(cjson.decode, rawMessage)
        if ok and type(decoded) == 'table' and decoded.snapshotRoute ~= nil then
          snapshotRoute = decoded.snapshotRoute
        end
      end

      -- Delete message key
      redis.call('DEL', messageKey)

      -- Remove from queue sorted set
      redis.call('ZREM', queueKey, runId)

      -- Remove from env queue (derive from rawQueueKey)
      -- rawQueueKey format: {org:X}:proj:Y:env:Z:queue:Q[:ck:C]
      local envMatch = string.match(rawQueueKey, ":env:([^:]+)")
      if envMatch then
        local envQueueKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:env:" .. envMatch
        redis.call('ZREM', envQueueKey, runId)
      end

      -- Remove from concurrency sets
      local concurrencyKey = queueKey .. ":currentConcurrency"
      local dequeuedKey = queueKey .. ":currentDequeued"
      redis.call('SREM', concurrencyKey, runId)
      redis.call('SREM', dequeuedKey, runId)

      -- Env concurrency (derive from rawQueueKey; must match RunQueueKeyProducer: org + proj + env)
      -- rawQueueKey format: {org:X}:proj:Y:env:Z:queue:Q[:ck:C]
      local projMatch = string.match(rawQueueKey, ":proj:([^:]+):env:")
      local envConcurrencyKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:proj:" .. (projMatch or "") .. ":env:" .. (envMatch or "") .. ":currentConcurrency"
      local envDequeuedKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:proj:" .. (projMatch or "") .. ":env:" .. (envMatch or "") .. ":currentDequeued"
      redis.call('SREM', envConcurrencyKey, runId)
      redis.call('SREM', envDequeuedKey, runId)

      -- Rebalance CK index if this is a CK queue
      local ckMatch = string.match(rawQueueKey, "(.-):ck:")
      if ckMatch then
        local ckIndexKey = keyPrefix .. ckMatch .. ":ckIndex"
        local earliest = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')
        if #earliest == 0 then
          redis.call('ZREM', ckIndexKey, rawQueueKey)
        else
          -- Keep a refused worker queue push's retry deadline, or this cancels its backoff.
          local indexScore = tonumber(earliest[2])
          local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. rawQueueKey))
          if retryAt and retryAt > indexScore then indexScore = retryAt end
          redis.call('ZADD', ckIndexKey, indexScore, rawQueueKey)
        end
      end

      -- Enqueue to TTL worker (runId is natural dedup key)
      local serializedItem = cjson.encode({
        job = "expireTtlRun",
        item = { runId = runId, orgId = orgId, queueKey = rawQueueKey, snapshotRoute = snapshotRoute },
        visibilityTimeoutMs = visibilityTimeoutMs,
        attempt = 0
      })
      redis.call('ZADD', workerQueueKey, nowMs, runId)
      redis.call('HSET', workerItemsKey, runId, serializedItem)

      -- Add to results
      table.insert(results, member)
    end
  end
end

return results
      `,
    });

    // Tracked variant: same as expireTtlRuns, with floored DECRs of the
    // per-base-queue lengthCounter (for every successful ZREM from a CK variant)
    // and runningCounter (when SREM from currentDequeued actually removed something).
    defineCommand("expireTtlRunsTracked", {
      numberOfKeys: 1,
      lua: `
local ttlQueueKey = KEYS[1]
local keyPrefix = ARGV[1]
local currentTime = tonumber(ARGV[2])
local batchSize = tonumber(ARGV[3])
local shardCount = tonumber(ARGV[4])
local workerQueueKey = ARGV[5]
local workerItemsKey = ARGV[6]
local visibilityTimeoutMs = tonumber(ARGV[7])

local function decrFloored(key)
  if tonumber(redis.call('GET', key) or '0') > 0 then
    redis.call('DECR', key)
  end
end
${gatesLua}

local expiredMembers = redis.call('ZRANGEBYSCORE', ttlQueueKey, '-inf', currentTime, 'LIMIT', 0, batchSize)

if #expiredMembers == 0 then
  return {}
end

local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local results = {}

for i, member in ipairs(expiredMembers) do
  local pipePos1 = string.find(member, "|", 1, true)
  if pipePos1 then
    local pipePos2 = string.find(member, "|", pipePos1 + 1, true)
    if pipePos2 then
      local rawQueueKey = string.sub(member, 1, pipePos1 - 1)
      local runId = string.sub(member, pipePos1 + 1, pipePos2 - 1)
      local orgId = string.sub(member, pipePos2 + 1)

      local queueKey = keyPrefix .. rawQueueKey

      redis.call('ZREM', ttlQueueKey, member)

      local orgKeyStart = string.find(rawQueueKey, "{org:", 1, true)
      local orgKeyEnd = string.find(rawQueueKey, "}", orgKeyStart, true)
      local orgFromQueue = string.sub(rawQueueKey, orgKeyStart + 5, orgKeyEnd - 1)

      local messageKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:message:" .. runId

      -- Read the message once BEFORE deleting it: the raw payload feeds the gate release and
      -- queued-counter delta, and its versioned snapshotRoute lets the TTL worker resolve each
      -- run's residency from the route the birth stamped (no per-run durable lookup on the worker side).
      local snapshotRoute = nil
      local rawPayload = redis.call('GET', messageKey)
      if rawPayload then
        local ok, decoded = pcall(cjson.decode, rawPayload)
        if ok and type(decoded) == 'table' and decoded.snapshotRoute ~= nil then
          snapshotRoute = decoded.snapshotRoute
        end
      end

      redis.call('DEL', messageKey)

      -- ZREM from queue; if successful AND this is a CK variant, DECR lengthCounter.
      local removedFromZset = redis.call('ZREM', queueKey, runId)
      if removedFromZset == 1 then
        __gateQueuedDeltaRaw(keyPrefix, rawPayload, -1)
      end

      local envMatch = string.match(rawQueueKey, ":env:([^:]+)")
      if envMatch then
        local envQueueKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:env:" .. envMatch
        redis.call('ZREM', envQueueKey, runId)
      end

      local concurrencyKey = queueKey .. ":currentConcurrency"
      local dequeuedKey = queueKey .. ":currentDequeued"
      local removedFromCurrent = redis.call('SREM', concurrencyKey, runId)
      local removedFromDequeued = redis.call('SREM', dequeuedKey, runId)
      __gatesRelease(keyPrefix, rawPayload, runId)

      local projMatch = string.match(rawQueueKey, ":proj:([^:]+):env:")
      local envConcurrencyKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:proj:" .. (projMatch or "") .. ":env:" .. (envMatch or "") .. ":currentConcurrency"
      local envDequeuedKey = keyPrefix .. "{org:" .. orgFromQueue .. "}:proj:" .. (projMatch or "") .. ":env:" .. (envMatch or "") .. ":currentDequeued"
      redis.call('SREM', envConcurrencyKey, runId)
      redis.call('SREM', envDequeuedKey, runId)

      -- Mirror the currentConcurrency SREM into the base groupConcurrency set for
      -- keyed and keyless queues alike, so a defensive removal always drains the
      -- total pool too.
      local ckMatch = string.match(rawQueueKey, "(.-):ck:")
      if removedFromCurrent == 1 then
        local groupBase = ckMatch or rawQueueKey
        redis.call('SREM', keyPrefix .. groupBase .. ":groupConcurrency", runId)
      end

      -- Rebalance CK index AND update counters if this is a CK queue
      if ckMatch then
        local lengthCounterKey = keyPrefix .. ckMatch .. ":lengthCounter"
        local runningCounterKey = keyPrefix .. ckMatch .. ":runningCounter"
        if removedFromZset == 1 then
          decrFloored(lengthCounterKey)
        end
        if removedFromDequeued == 1 then
          decrFloored(runningCounterKey)
        end

        local ckIndexKey = keyPrefix .. ckMatch .. ":ckIndex"
        local earliest = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')
        if #earliest == 0 then
          redis.call('ZREM', ckIndexKey, rawQueueKey)
        else
          -- Keep a refused worker queue push's retry deadline, or this cancels its backoff.
          local indexScore = tonumber(earliest[2])
          local retryAt = tonumber(redis.call('GET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. rawQueueKey))
          if retryAt and retryAt > indexScore then indexScore = retryAt end
          redis.call('ZADD', ckIndexKey, indexScore, rawQueueKey)
        end
      end

      local serializedItem = cjson.encode({
        job = "expireTtlRun",
        item = { runId = runId, orgId = orgId, queueKey = rawQueueKey, snapshotRoute = snapshotRoute },
        visibilityTimeoutMs = visibilityTimeoutMs,
        attempt = 0
      })
      redis.call('ZADD', workerQueueKey, nowMs, runId)
      redis.call('HSET', workerItemsKey, runId, serializedItem)

      table.insert(results, member)
    end
  end
end

return results
      `,
    });

    defineCommand("dequeueMessagesFromQueue", {
      numberOfKeys: 12,
      lua: `
local queueKey = KEYS[1]
local queueConcurrencyLimitKey = KEYS[2]
local envConcurrencyLimitKey = KEYS[3]
local envConcurrencyLimitBurstFactorKey = KEYS[4]
local queueCurrentConcurrencyKey = KEYS[5]
local envCurrentConcurrencyKey = KEYS[6]
local messageKeyPrefix = KEYS[7]
local envQueueKey = KEYS[8]
local masterQueueKey = KEYS[9]
local ttlQueueKey = KEYS[10]  -- Optional: TTL sorted set key (empty string if not used)
-- Total-cap keys (KEYS 11-12)
local groupConcurrencyKey = KEYS[11]
local totalConcurrencyLimitKey = KEYS[12]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local queueName = ARGV[1]
local currentTime = tonumber(ARGV[2])
local defaultEnvConcurrencyLimit = ARGV[3]
local defaultEnvConcurrencyBurstFactor = ARGV[4]
local keyPrefix = ARGV[5]
local maxCount = tonumber(ARGV[6] or '1')
local gatesEnabled = ARGV[7] == '1'
local totalConcurrencyEnabled = ARGV[8] == '1'
local concurrencyKeyLimitsEnabled = ARGV[9] == '1'
local reconcileEnabled = ARGV[10] == '1'
local reconcileScanCount = tonumber(ARGV[11]) or 100
local reconcileLockTtl = tonumber(ARGV[12]) or 10
local reconcileMaxPasses = tonumber(ARGV[13]) or 2
${workerQueuePushStateLua()}
${QUEUE_METRICS_GAUGE_PRELUDE}
${gateParts.parking}${gateParts.reconcile}
local __reconcile = __reconcileNew(reconcileEnabled, reconcileScanCount, reconcileLockTtl, reconcileMaxPasses)
-- Sample-at-return: the gauge is computed once, by the return wrapper, so every
-- exit emits the state as of that exit (post-admission on the success path) and
-- no path pays for a sample that a later one would overwrite. The reconcile
-- counters ride on the third slot of the same reply.
local function __qmsample()
${QUEUE_METRICS_GAUGE_LUA}
end
-- reply[5]: which limit made this call return nothing ('env' | 'queue'), so the
-- master-queue consumer can stop calling queues that cannot dequeue.
local __throttled = false
do
  local __qmret_inner = __qmret
  __qmret = function(r)
    __qmsample()
    local reply = __qmret_inner(r)
    reply[3] = __reconcileReply(__reconcile)
    reply[4] = ${WORKER_QUEUE_PUSH_FAILURES_REPLY_LUA}
    reply[5] = __throttled
    return reply
  end
end

-- Check current env concurrency against the limit
local envCurrentConcurrency = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
local envConcurrencyLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
local envConcurrencyLimitBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
local envConcurrencyLimitWithBurstFactor = math.floor(envConcurrencyLimit * envConcurrencyLimitBurstFactor)

if envCurrentConcurrency >= envConcurrencyLimitWithBurstFactor then
    __throttled = 'env'
    return __qmret(nil)
end

-- Check current queue concurrency against the limit
local queueCurrentConcurrency = tonumber(redis.call('SCARD', queueCurrentConcurrencyKey) or '0')
local ownQueueConcurrencyLimit = tonumber(redis.call('GET', queueConcurrencyLimitKey) or '1000000')
local queueConcurrencyLimit = math.min(ownQueueConcurrencyLimit, envConcurrencyLimit)
local totalQueueConcurrencyLimit = queueConcurrencyLimit

-- Check condition only if concurrencyLimit exists
if queueCurrentConcurrency >= totalQueueConcurrencyLimit then
    -- Only the queue's own limit counts as 'queue'. A queue capped by the env's base limit is
    -- not reported: raising the env limit doesn't wake it, so it keeps the cooloff ramp.
    if ownQueueConcurrencyLimit <= envConcurrencyLimit then
        __throttled = 'queue'
    end
    return __qmret(nil)
end

-- Calculate how many messages we can actually dequeue based on concurrency limits
local envAvailableCapacity = envConcurrencyLimitWithBurstFactor - envCurrentConcurrency
local queueAvailableCapacity = totalQueueConcurrencyLimit - queueCurrentConcurrency
local actualMaxCount = math.min(maxCount, envAvailableCapacity, queueAvailableCapacity)

-- Total-cap gate: every admit joins the group set, so the batch is bounded by the
-- env-clamped total limit's remaining capacity. At saturation, run the bounded
-- reconcile once (heals leaked members) and re-check before giving up.
if totalConcurrencyEnabled then
  local rawTotalLimit = __totalLimitRaw()
  if rawTotalLimit then
    local totalLimit = math.min(tonumber(rawTotalLimit), envConcurrencyLimit)
    local groupCurrentConcurrency = tonumber(redis.call('SCARD', groupConcurrencyKey) or '0')
    if groupCurrentConcurrency >= totalLimit then
      __gateReconcile(groupConcurrencyKey, messageKeyPrefix, keyPrefix, __reconcile, 'group', totalLimit)
      groupCurrentConcurrency = tonumber(redis.call('SCARD', groupConcurrencyKey) or '0')
    end
    actualMaxCount = math.min(actualMaxCount, totalLimit - groupCurrentConcurrency)
  end
end

if actualMaxCount <= 0 then
    return __qmret(nil)
end

-- Attempt to dequeue messages up to actualMaxCount
local messages = redis.call('ZRANGEBYSCORE', queueKey, '-inf', currentTime, 'WITHSCORES', 'LIMIT', 0, actualMaxCount)

if #messages == 0 then
    return __qmret(nil)
end

${workerQueuePushHelpersLua(14, 15)}
${gateParts.gateKeys}
${gateParts.admit}
local results = {}
local dequeuedCount = 0

-- Process messages in pairs (messageId, score)
for i = 1, #messages, 2 do
    local messageId = messages[i]
    local messageScore = tonumber(messages[i + 1])

    -- Get the message payload
    local messageKey = messageKeyPrefix .. messageId
    local messagePayload = redis.call('GET', messageKey)

    if messagePayload then
        -- Parse the message to check for TTL expiration
        local messageData = cjson.decode(messagePayload)
        local ttlExpiresAt = messageData and messageData.ttlExpiresAt

        -- Check if TTL has expired
        if ttlExpiresAt and ttlExpiresAt <= currentTime then
            -- TTL expired - remove from dequeue queues so it won't be retried,
            -- leave messageKey intact, and (re-)register the TTL entry so the
            -- TTL consumer can discover and properly expire the run. The entry
            -- is removed on first dequeue, so it cannot be assumed to exist.
            local removedExpired = redis.call('ZREM', queueKey, messageId)
            redis.call('ZREM', envQueueKey, messageId)
            if removedExpired == 1 then
              __gateQueuedDelta(keyPrefix, messageData, -1)
            end
            if ttlQueueKey and ttlQueueKey ~= '' then
                local ttlMember = queueName .. '|' .. messageId .. '|' .. (messageData.orgId or '')
                redis.call('ZADD', ttlQueueKey, ttlExpiresAt, ttlMember)
            end
        else
            local gatesAllow = true
            if gatesEnabled then
              gatesAllow = __gatesHaveCapacity(keyPrefix, messageData, messageId, envConcurrencyLimit, messageKeyPrefix, __reconcile, concurrencyKeyLimitsEnabled)
            end

            if gatesAllow and __pushToWorkerQueue(messageData, messageId) then
              local removedFromQueue = redis.call('ZREM', queueKey, messageId)
              redis.call('ZREM', envQueueKey, messageId)
              if removedFromQueue == 1 then
                __gateQueuedDelta(keyPrefix, messageData, -1)
              end
              redis.call('SADD', queueCurrentConcurrencyKey, messageId)
              redis.call('SADD', envCurrentConcurrencyKey, messageId)
              if totalConcurrencyEnabled then
                redis.call('SADD', groupConcurrencyKey, messageId)
              end
              if gatesEnabled then
                __gatesAcquire(keyPrefix, messageData, messageId)
              end

              if ttlQueueKey and ttlQueueKey ~= '' and ttlExpiresAt then
                  local ttlMember = queueName .. '|' .. messageId .. '|' .. (messageData.orgId or '')
                  redis.call('ZREM', ttlQueueKey, ttlMember)
              end

              table.insert(results, messageId)
              table.insert(results, messageScore)
              table.insert(results, messagePayload)

              dequeuedCount = dequeuedCount + 1
            elseif gatesAllow then
              __deferRefusedRun(queueKey, envQueueKey, messageId, currentTime)
            end
        end
    else
        -- Stale entry: message key was already deleted (e.g. acknowledged),
        -- but the sorted set member was not cleaned up. Remove it so it
        -- doesn't block newer messages from being dequeued.
        redis.call('ZREM', queueKey, messageId)
        redis.call('ZREM', envQueueKey, messageId)
    end
end

-- Rebalance the parent queues only once after all dequeues
local earliestMessage = redis.call('ZRANGE', queueKey, 0, 0, 'WITHSCORES')

if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, queueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], queueName)
end

-- Return results as a flat array: [messageId1, messageScore1, messagePayload1, messageId2, messageScore2, messagePayload2, ...]
return __qmret(results)
      `,
    });

    // CK-aware dequeue: iterates CK sub-queues from the CK index, with DECR of the
    // per-base-queue lengthCounter for every message removed from a CK variant
    // (normal dequeue, TTL-expired, or stale-orphan path — all of which were
    // counted at enqueue time).
    defineCommand("dequeueMessagesFromCkQueueTracked", {
      numberOfKeys: 13,
      lua: `
local ckIndexKey = KEYS[1]
local queueConcurrencyLimitKey = KEYS[2]
local envConcurrencyLimitKey = KEYS[3]
local envConcurrencyLimitBurstFactorKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local messageKeyPrefix = KEYS[6]
local envQueueKey = KEYS[7]
local masterQueueKey = KEYS[8]
local ttlQueueKey = KEYS[9]
local lengthCounterKey = KEYS[10]
local runningCounterKey = KEYS[11]
local groupConcurrencyKey = KEYS[12]
local totalConcurrencyLimitKey = KEYS[13]
local __rawTotalLimit = nil
local function __totalLimitRaw()
  if __rawTotalLimit == nil then
    __rawTotalLimit = redis.call('GET', totalConcurrencyLimitKey) or false
  end
  return __rawTotalLimit
end

local ckWildcardName = ARGV[1]
local currentTime = tonumber(ARGV[2])
local defaultEnvConcurrencyLimit = ARGV[3]
local defaultEnvConcurrencyBurstFactor = ARGV[4]
local keyPrefix = ARGV[5]
local maxCount = tonumber(ARGV[6] or '1')
local totalConcurrencyEnabled = ARGV[7] == '1'
local gatesEnabled = ARGV[8] == '1'
local concurrencyKeyLimitsEnabled = ARGV[9] == '1'
local reconcileEnabled = ARGV[10] == '1'
local reconcileScanCount = tonumber(ARGV[11]) or 100
local reconcileLockTtl = tonumber(ARGV[12]) or 10
local reconcileMaxPasses = tonumber(ARGV[13]) or 2
-- Skip-ahead: how many candidate windows a call may read when gate-blocked sub-queues do
-- not count against the window. 0 leaves the read and the window as they were.
local skipAheadMult = tonumber(ARGV[14]) or 0
-- Most runs one concurrency key may take in this call. 1 takes one run a key. Above 1, budget
-- the first pass leaves goes to the keys that took a run in it (see __nextWork).
local maxPerKey = math.max(1, math.floor(tonumber(ARGV[17]) or 1))
${workerQueuePushStateLua()}
local __hints = nil
if skipAheadMult > 0 and gatesEnabled then __hints = {} end
local RECONCILE_SCAN_PASSES = 6
local RECONCILE_PASS_CEILING = 30
-- Set when the call used up its whole read stepping over gate-blocked sub-queues and more
-- sub-queues were still due behind it. Rides the reply's fourth slot.
local __skipExhausted = false
local gateSkipped = 0
${QUEUE_METRICS_GAUGE_PRELUDE}
${gateParts.parking}${gateParts.reconcile}
${parkLua(`
-- Gate parking: a gate-blocked sub-queue comes back after parked / parkRate seconds, 1s to
-- parkMaxMs and no later than its head's TTL, where parked is how many sub-queues of this
-- queue are not yet due (counted once a call). It also waits on its pool (see __poolWake).
-- A block with no pool to wait on, or at a pool its own check just pruned, keeps the 1s retry.
-- So does a block on a queue with fewer than parkRate sub-queues waiting or being read, unless its pool is
-- busy: its park would be the 1s floor, the retry's own length, so it records no waiter and runs
-- the retry's one command. A pool is busy for 1-2 * parkMaxMs after its last park at or above the
-- rate (its parkBusy marker, which wakes never remove), so the last keys of a draining backlog
-- keep being woken as slots free. Parks below the rate do not extend the marker or the waiters'
-- expiry, so a pool returns to the retry once that backlog is over.
local parkRate, parkMaxMs = tonumber(ARGV[18]), tonumber(ARGV[19])
local parkedCount = nil
local poolBusy = {}
local envMarked = {}
-- This call's blocks, for the run queue's park metrics. Rides the reply's sixth slot when it
-- handled any: {parked, retried below the rate, retried with no pool to wait on, parkedCount
-- (-1 when not counted), longest park ms, then parks of <=1s, <=5s, <=15s, <=30s, longer}.
local __parkStats = {0, 0, 0, -1, 0, 0, 0, 0, 0, 0}
local function __park(candidate, ckQueueName, messageScore, dueUnread)
  if not __parkPool then
    redis.call('ZADD', ckIndexKey, currentTime + 1000, ckQueueName)
    __parkStats[3] = __parkStats[3] + 1
    return
  end
  if parkedCount == nil then
    -- The sub-queues this call read and has not handled yet are due, and may be blocked too.
    -- Count them, or a burst blocked all at once never reaches the rate: its retries all come
    -- due together, so the not-yet-due count stays near zero. Those it has handled are counted
    -- by the ZCOUNT once a backoff or park moved them into the future, so are left out here.
    -- Counting runnable ones too only errs towards parking.
    parkedCount = redis.call('ZCOUNT', ckIndexKey, '(' .. currentTime, '+inf') + dueUnread
    __parkStats[4] = parkedCount
  end
  local belowRate = parkedCount < parkRate
  local busyKey = __parkBusyKey(__parkPool)
  if belowRate then
    local busy = poolBusy[busyKey]
    if busy == nil then
      busy = redis.call('EXISTS', busyKey) == 1
      poolBusy[busyKey] = busy
    end
    if not busy then
      -- The retry, no later than the head's TTL, as a park would be.
      local retryAt = currentTime + 1000
      if type(__parkTtl) == 'number' and __parkTtl > 0 and __parkTtl < retryAt then retryAt = __parkTtl end
      redis.call('ZADD', ckIndexKey, retryAt, ckQueueName)
      __parkStats[2] = __parkStats[2] + 1
      return
    end
  elseif poolBusy[busyKey] == nil then
    -- Once per pool a call, and only once less than one longest park is left, so a busy pool's
    -- marker is rewritten about once a longest park, not on every park. It never shortens the
    -- marker, and a pool stays busy for one to two longest parks after its last park here.
    if redis.call('PTTL', busyKey) < parkMaxMs then
      redis.call('SET', busyKey, '1', 'PX', 2 * parkMaxMs)
    end
    poolBusy[busyKey] = true
  end
  -- Once per environment a call: mark it parked, never shortening the mark.
  local parkedKey = __envParkedKey(__parkPool)
  if parkedKey and not envMarked[parkedKey] then
    if redis.call('PTTL', parkedKey) < 2 * parkMaxMs then
      redis.call('SET', parkedKey, '1', 'PX', 2 * parkMaxMs)
    end
    envMarked[parkedKey] = true
    __envParked[parkedKey] = true
  end
  local parkMs = math.min(parkMaxMs, math.max(1000, math.floor(parkedCount * 1000 / parkRate)))
  -- Spread above the 1s floor, +-25% by candidate, so one call's parks do not come due together.
  parkMs = math.min(parkMaxMs, 1000 + math.floor((parkMs - 1000) * (0.75 + 0.5 * ((candidate * 0.6180339887) % 1))))
  local parkUntil = currentTime + parkMs
  if type(__parkTtl) == 'number' and __parkTtl > 0 and __parkTtl < parkUntil then parkUntil = __parkTtl end
  redis.call('ZADD', ckIndexKey, parkUntil, ckQueueName)
  __parkStats[1] = __parkStats[1] + 1
  local parkedMs = parkUntil - currentTime
  if parkedMs > __parkStats[5] then __parkStats[5] = parkedMs end
  local bucket = 10
  if parkedMs <= 1000 then bucket = 6 elseif parkedMs <= 5000 then bucket = 7
  elseif parkedMs <= 15000 then bucket = 8 elseif parkedMs <= 30000 then bucket = 9 end
  __parkStats[bucket] = __parkStats[bucket] + 1
  local q = string.find(ckQueueName, ':queue:', 1, true)
  if q then
    local waitersKey = __waitersKey(__parkPool)
    -- A pool that stays full keeps its oldest 1000 waiters; the rest are found when their park ends.
    if redis.call('ZADD', waitersKey, messageScore, string.sub(masterQueueKey, #keyPrefix + 1) .. '|' .. string.sub(ckQueueName, q + 7)) == 1 then
      redis.call('ZREMRANGEBYRANK', waitersKey, 1000, -1)
    end
    -- Never shorten the expiry: keys parked under a longer max still need their waiter entry.
    -- A park below the rate lasts the 1s floor: it only gives waiters it created an expiry.
    local ttl = redis.call('PTTL', waitersKey)
    if (not belowRate and ttl < 2 * parkMaxMs) or ttl < 0 then
      redis.call('PEXPIRE', waitersKey, 2 * parkMaxMs)
    end
  end
end`)}
-- A call that reads further backs off more saturated pools at once, so its reconcile work
-- is bounded by members scanned rather than by passes alone. It always gets
-- RECONCILE_SCAN_PASSES passes; beyond those it may go on, over at most
-- RECONCILE_PASS_CEILING sets, until it has scanned that many passes' worth of members.
-- Many small leaked pools then heal no slower than they did a window at a time, and a
-- call that meets large saturated sets scans little more than those passes would. A
-- larger configured budget is kept, and a budget of zero stays zero.
local reconcileScanBudget = nil
local reconcileFreePasses = nil
if __hints and reconcileMaxPasses > 0 then
  reconcileFreePasses = math.max(reconcileMaxPasses, RECONCILE_SCAN_PASSES)
  reconcileScanBudget = reconcileFreePasses * reconcileScanCount
  reconcileMaxPasses = math.max(reconcileMaxPasses, RECONCILE_PASS_CEILING)
end
local __reconcile = __reconcileNew(reconcileEnabled, reconcileScanCount, reconcileLockTtl, reconcileMaxPasses, reconcileScanBudget, reconcileFreePasses)
-- Sample-at-return: the gauge is computed once, by the return wrapper, so every
-- exit emits the state as of that exit (post-admission on the success path) and
-- no path pays for a sample that a later one would overwrite. The reconcile
-- counters ride on the third slot of the same reply.
local function __qmsample()
${QUEUE_METRICS_CK_DEQUEUE_GAUGE_LUA}
end
do
  local __qmret_inner = __qmret
  __qmret = function(r)
    __qmsample()
    local reply = __qmret_inner(r)
    reply[3] = __reconcileReply(__reconcile)
    reply[4] = __skipExhausted and 1 or 0
    reply[5] = ${WORKER_QUEUE_PUSH_FAILURES_REPLY_LUA}
    return reply
  end
end${parkLua(`
do
  local __qmret_sampled = __qmret
  __qmret = function(r)
    local reply = __qmret_sampled(r)
    if __parkStats[1] + __parkStats[2] + __parkStats[3] > 0 then
      reply[6] = __parkStats
    end
    return reply
  end
end`)}

local function decrLengthCounter()
  if tonumber(redis.call('GET', lengthCounterKey) or '0') > 0 then
    redis.call('DECR', lengthCounterKey)
  end
end

-- Check env concurrency
local envCurrentConcurrency = tonumber(redis.call('SCARD', envCurrentConcurrencyKey) or '0')
local envConcurrencyLimit = tonumber(redis.call('GET', envConcurrencyLimitKey) or defaultEnvConcurrencyLimit)
local envConcurrencyLimitBurstFactor = tonumber(redis.call('GET', envConcurrencyLimitBurstFactorKey) or defaultEnvConcurrencyBurstFactor)
local envConcurrencyLimitWithBurstFactor = math.floor(envConcurrencyLimit * envConcurrencyLimitBurstFactor)

if envCurrentConcurrency >= envConcurrencyLimitWithBurstFactor then
  return __qmret(nil)
end

local queueConcurrencyLimitRaw = redis.call('GET', queueConcurrencyLimitKey)
local queueConcurrencyLimit = math.min(tonumber(queueConcurrencyLimitRaw or '1000000'), envConcurrencyLimit)

local envAvailableCapacity = envConcurrencyLimitWithBurstFactor - envCurrentConcurrency
local actualMaxCount = math.min(maxCount, envAvailableCapacity)

-- Total-cap gate: track the remaining headroom across ALL ck variants
-- (groupConcurrency SCARD vs the env-clamped total limit). Admission below
-- decrements the headroom per new member, and a message that is ALREADY a
-- group member passes even at zero headroom: it holds its own slot (an
-- unmirrored release from an older build can leave a queued run's membership
-- behind, and blocking on it would deadlock the run against itself).
local totalHeadroom = nil
if totalConcurrencyEnabled then
  local rawTotalLimit = __totalLimitRaw()
  if rawTotalLimit then
    local totalConcurrencyLimit = math.min(tonumber(rawTotalLimit), envConcurrencyLimit)
    local groupCurrentConcurrency = tonumber(redis.call('SCARD', groupConcurrencyKey) or '0')

    -- Self-heal before holding the queue at its limit: a member with no message
    -- key is dead, and a member absent from its home currentConcurrency set is
    -- not in flight (group membership is a strict mirror of it), so neither
    -- holds a legitimate slot. Both are pruned by the shared bounded reconcile.
    if groupCurrentConcurrency >= totalConcurrencyLimit then
      __gateReconcile(groupConcurrencyKey, messageKeyPrefix, keyPrefix, __reconcile, 'group', totalConcurrencyLimit)
      groupCurrentConcurrency = tonumber(redis.call('SCARD', groupConcurrencyKey) or '0')
    end

    totalHeadroom = totalConcurrencyLimit - groupCurrentConcurrency
  end
end

if actualMaxCount <= 0 then
  return __qmret(nil)
end

-- shortcut: other keys stay at their usual wait up to a few hundred gate-blocked
-- sub-queues on a queue. Past that the blocked backlog is swept at about one read budget a
-- call (__skipExhausted counts those calls); a queue that lives there needs blocked
-- sub-queues taken out of the index rather than stepped over.
local windowLeft = actualMaxCount * 3
local readCount = windowLeft
local fetchCount = readCount
if __hints then
  readCount = windowLeft * skipAheadMult
  -- One past the read, never processed: its presence is what says more was still due.
  fetchCount = readCount + 1
end
local ckQueues = redis.call('ZRANGEBYSCORE', ckIndexKey, '-inf', tostring(currentTime), 'LIMIT', 0, fetchCount)

if #ckQueues == 0 then
  local anyIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
  if #anyIdx == 0 then
    redis.call('ZREM', masterQueueKey, ckWildcardName)
  else
    redis.call('ZADD', masterQueueKey, anyIdx[2], ckWildcardName)
  end
  return __qmret(nil)
end

${workerQueuePushHelpersLua(15, 16)}
${gateParts.gateKeys}
${gateParts.admit}
local results = {}
local dequeuedCount = 0

-- Re-scores a sub-queue in the index at its oldest run, or drops it when it is empty.
local function __rescore(fullQueueKey, ckQueueName)
  local earliest = redis.call('ZRANGE', fullQueueKey, 0, 0, 'WITHSCORES')
  if #earliest == 0 then
    redis.call('ZREM', ckIndexKey, ckQueueName)
  else
    redis.call('ZADD', ckIndexKey, earliest[2], ckQueueName)
  end
end

-- Top-up state. nextRound holds the keys that took every run they asked for, in the order they
-- were read. takenByKey counts each key's runs in this call. A key waiting for another round is
-- re-scored once, when it is done (rescoreLater), instead of after every read.
local nextRound, takenByKey, rescoreLater, rescoreOrder = {}, {}, {}, {}
local round, roundIndex, firstPassIndex, roundShare = nil, 0, 0, 0

-- The next sub-queue to read and how many runs to ask it for, or nil when the call is done.
-- The first pass reads the window in score order and asks each sub-queue for one run, as it
-- always has. While budget is left, rounds over the keys that filled their ask follow. A round's
-- share is fixed when it starts, so a key that takes less leaves the rest to the next round
-- for every key, not only to the keys after it. Each key is capped at maxPerKey runs a call.
-- The last value is how many read sub-queues are still due and unhandled, for parking.
local function __nextWork()
  if round == nil then
    firstPassIndex = firstPassIndex + 1
    local name = ckQueues[firstPassIndex]
    if name and dequeuedCount < actualMaxCount and windowLeft > 0 and firstPassIndex <= readCount then
      return firstPassIndex, name, 1, #ckQueues - firstPassIndex + 1
    end
    round = {}
  end
  while true do
    roundIndex = roundIndex + 1
    local entry = round[roundIndex]
    if entry == nil then
      if #nextRound == 0 or dequeuedCount >= actualMaxCount then return nil end
      round, nextRound, roundIndex = nextRound, {}, 0
      roundShare = math.max(1, math.floor((actualMaxCount - dequeuedCount) / #round))
    else
      local left = actualMaxCount - dequeuedCount
      if left <= 0 then return nil end
      local take = math.min(roundShare, left, maxPerKey - takenByKey[entry[2]])
      if take > 0 then return entry[1], entry[2], take, #round - roundIndex + #nextRound end
    end
  end
end

while true do
  local candidate, ckQueueName, takeCount, dueUnread = __nextWork()
  if candidate == nil then
    break
  end
  local inTopUp = round ~= nil${parkLua(`
  local admittedBefore = dequeuedCount`)}

  local fullQueueKey = keyPrefix .. ckQueueName
  -- Every path below writes this sub-queue's score, except one that waits for another round.
  rescoreLater[ckQueueName] = nil
  local blockedByGates = false
  -- Retry deadline of this variant's refused run, or false.
  local pushRetryAt = false

  local ckConcurrencyKey = fullQueueKey .. ':currentConcurrency'
  local ckCurrentConcurrency = tonumber(redis.call('SCARD', ckConcurrencyKey) or '0')

  -- A per-key override (set through the override API) caps this key's pool instead of the
  -- queue's perKey, env-clamped.
  local perKeyLimit = queueConcurrencyLimit
  if concurrencyKeyLimitsEnabled then
    perKeyLimit = math.min(tonumber(__perKeyLimitRaw(true, queueConcurrencyLimitRaw, __ckLimitKeyFromVariant(fullQueueKey))), envConcurrencyLimit)
  end

  if ckCurrentConcurrency >= perKeyLimit then
    -- Back a blocked variant off so it cannot pin the bounded candidate window
    -- and starve later keys (acute with a zero per-key override, which never
    -- self-clears). Acks and nacks rebalance the score back to the oldest
    -- message, so the key is eligible again the moment capacity frees.
    redis.call('ZADD', ckIndexKey, currentTime + 1000, ckQueueName)
  end

  if ckCurrentConcurrency < perKeyLimit then
    takeCount = math.min(takeCount, perKeyLimit - ckCurrentConcurrency)
    -- With top-up on, read one run past the ask: a key with no further due run gets no round.
    local readLimit = takeCount
    if maxPerKey > 1 then readLimit = takeCount + 1 end
    local messages = redis.call('ZRANGEBYSCORE', fullQueueKey, '-inf', tostring(currentTime), 'WITHSCORES', 'LIMIT', 0, readLimit)
    local hasMoreDue = #messages > 2 * takeCount
    local keyTaken = 0

    if #messages >= 2 then
      local messageScore
      -- In order, stopping at the first run not admitted: a blocked, refused, expired or
      -- missing run ends this key's turn, as it ends the single read of the first pass.
      for messageIndex = 1, math.min(#messages, 2 * takeCount), 2 do
      local messageId = messages[messageIndex]
      messageScore = messages[messageIndex + 1]
      local takenBefore = dequeuedCount

      if __hints and __hintBlocked(__hints, fullQueueKey, messageId, currentTime, envConcurrencyLimit, concurrencyKeyLimitsEnabled, messageKeyPrefix, keyPrefix, __reconcile) then
        blockedByGates = true
      else
      local messageKey = messageKeyPrefix .. messageId
      local messagePayload = redis.call('GET', messageKey)

      if messagePayload then
        local messageData = cjson.decode(messagePayload)
        local ttlExpiresAt = messageData and messageData.ttlExpiresAt

        if ttlExpiresAt and ttlExpiresAt <= currentTime then
          local removedExpired = redis.call('ZREM', fullQueueKey, messageId)
          redis.call('ZREM', envQueueKey, messageId)
          decrLengthCounter()
          if removedExpired == 1 then
            __gateQueuedDelta(keyPrefix, messageData, -1)
          end
          if ttlQueueKey and ttlQueueKey ~= '' then
            local ttlMember = ckQueueName .. '|' .. messageId .. '|' .. (messageData.orgId or '')
            redis.call('ZADD', ttlQueueKey, ttlExpiresAt, ttlMember)
          end
        else
          local gatesAllow, blockedKind, blockedBase, blockedKey = true, nil, nil, nil
          local prunedBefore = __reconcile.prunedGone + __reconcile.prunedOrphan
          if gatesEnabled then
            gatesAllow, blockedKind, blockedBase, blockedKey = __gatesHaveCapacity(keyPrefix, messageData, messageId, envConcurrencyLimit, messageKeyPrefix, __reconcile, concurrencyKeyLimitsEnabled)
          end
          if not gatesAllow then
            blockedByGates = true
            if __hints then
              __hintBlock(__hints, __reconcile.prunedGone + __reconcile.prunedOrphan > prunedBefore, fullQueueKey, messageId, blockedKind, blockedBase, blockedKey, ttlExpiresAt)
            end
          end

          local alreadyInGroup = false
          local totalAllows = true
          if totalHeadroom ~= nil then
            alreadyInGroup = redis.call('SISMEMBER', groupConcurrencyKey, messageId) == 1
            totalAllows = alreadyInGroup or totalHeadroom > 0
          end

          if gatesAllow and totalAllows and __pushToWorkerQueue(messageData, messageId) then
            local removedFromQueue = redis.call('ZREM', fullQueueKey, messageId)
            redis.call('ZREM', envQueueKey, messageId)
            decrLengthCounter()
            if removedFromQueue == 1 then
              __gateQueuedDelta(keyPrefix, messageData, -1)
            end
            redis.call('SADD', ckConcurrencyKey, messageId)
            redis.call('SADD', envCurrentConcurrencyKey, messageId)
            if totalConcurrencyEnabled then
              redis.call('SADD', groupConcurrencyKey, messageId)
              if totalHeadroom ~= nil and not alreadyInGroup then
                totalHeadroom = totalHeadroom - 1
              end
            end
            if gatesEnabled then
              __gatesAcquire(keyPrefix, messageData, messageId)
            end

            if ttlQueueKey and ttlQueueKey ~= '' and ttlExpiresAt then
              local ttlMember = ckQueueName .. '|' .. messageId .. '|' .. (messageData.orgId or '')
              redis.call('ZREM', ttlQueueKey, ttlMember)
            end

            table.insert(results, messageId)
            table.insert(results, messageScore)
            table.insert(results, messagePayload)

            dequeuedCount = dequeuedCount + 1
          elseif gatesAllow and totalAllows then
            -- Re-score the head too: an enqueue rebuilds the index score from the head, and
            -- would otherwise undo the backoff below.
            pushRetryAt = __deferRefusedRun(fullQueueKey, envQueueKey, messageId, currentTime)
          end
        end
      else
        redis.call('ZREM', fullQueueKey, messageId)
        redis.call('ZREM', envQueueKey, messageId)
        decrLengthCounter()
      end
      end

      if dequeuedCount == takenBefore then
        break
      end
      keyTaken = keyTaken + 1
      end
      takenByKey[ckQueueName] = (takenByKey[ckQueueName] or 0) + keyTaken

      if blockedByGates then
        ${parkLua("__park(candidate, ckQueueName, messageScore, dueUnread)") || "redis.call('ZADD', ckIndexKey, currentTime + 1000, ckQueueName)"}
      elseif pushRetryAt then
        -- Same backoff as a blocked variant, so a refused push cannot pin the window. The index
        -- takes the run's own deadline, so variants refused in one call keep their order. The
        -- deadline is also kept on its own, so an enqueue into this variant keeps it.
        redis.pcall('ZADD', ckIndexKey, pushRetryAt, ckQueueName)
        redis.pcall('SET', keyPrefix .. '${CK_PUSH_RETRY_KEY_PREFIX}' .. ckQueueName, pushRetryAt, 'PX', pushRetryAt - currentTime)
      elseif hasMoreDue and keyTaken == takeCount and takenByKey[ckQueueName] < maxPerKey
        and ckCurrentConcurrency + keyTaken < perKeyLimit then
        -- It took all it asked for and has room for more: it may get another round.
        table.insert(nextRound, {candidate, ckQueueName})
        rescoreLater[ckQueueName] = fullQueueKey
        table.insert(rescoreOrder, ckQueueName)
      else
        __rescore(fullQueueKey, ckQueueName)
      end
    else
      __rescore(fullQueueKey, ckQueueName)
    end
  end
${parkLua(`  -- Its hint's pool had room that this run did not take: pass the slot to the next waiter there.
  if __parkRoom and __parkRoom ~= __parkPool and dequeuedCount == admittedBefore then
    __poolWake(__parkRoom, keyPrefix, 1)
  end
  __parkPool, __parkTtl, __parkRoom = nil, nil, nil
`)}  if not inTopUp then
    if __hints and blockedByGates then gateSkipped = gateSkipped + 1 else windowLeft = windowLeft - 1 end
  end
end
-- Keys still waiting for a round when the budget ran out.
for _, name in ipairs(rescoreOrder) do
  if rescoreLater[name] then
    __rescore(rescoreLater[name], name)
    rescoreLater[name] = nil
  end
end
if gateSkipped > 0 and #ckQueues > readCount and dequeuedCount < actualMaxCount and windowLeft > 0 then
  __skipExhausted = true
end

local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

return __qmret(results)
      `,
    });

    defineCommand("dequeueMessageFromWorkerQueueNonBlocking", {
      lua: `
for index, workerQueueKey in ipairs(KEYS) do
  local messageId = redis.call('LPOP', workerQueueKey)
  if messageId then
    local queueLength = 0
    local selectedQueueLength = 0
    for keyIndex, key in ipairs(KEYS) do
      local length = redis.call('LLEN', key)
      queueLength = queueLength + length
      if keyIndex == index then
        selectedQueueLength = length
      end
    end
    return {messageId, queueLength, index, selectedQueueLength}
  end
end
return nil
      `,
    });

    defineCommand("dequeueMessageFromKey", {
      numberOfKeys: 1,
      lua: `
-- Keys:
local messageKey = KEYS[1]

-- Args:
local keyPrefix = ARGV[1]

-- Get the raw messages string
local message = redis.call('GET', messageKey)

if not message then
  return nil
end

-- Parse the message
local messageData = cjson.decode(message)

-- Construct the "current dequeued" keys for the queue and the environment
local queueCurrentDequeuedKey = keyPrefix .. messageData.queue .. ':currentDequeued'
local envCurrentDequeuedKey = keyPrefix ..  string.match(messageData.queue, "(.+):queue:") .. ":currentDequeued"

-- Update the concurrency keys
redis.call('SADD', queueCurrentDequeuedKey, messageData.runId)
redis.call('SADD', envCurrentDequeuedKey, messageData.runId)

-- Return the message data
return message
      `,
    });

    // Tracked variant: same as dequeueMessageFromKey, plus runningCounter INCR
    // when the message lives on a CK variant queue. The runningCounter is
    // lazy-initialized from the existing ckIndex variants' currentDequeued sets.
    // Note: ckIndex only tracks variants that currently have queued messages,
    // so the init misses any variant that's "running-only" (all messages
    // dequeued, none queued). Those are reabsorbed naturally as messages ack
    // (floored DECR) and new dequeues land.
    defineCommand("dequeueMessageFromKeyTracked", {
      numberOfKeys: 1,
      lua: `
local messageKey = KEYS[1]
local keyPrefix = ARGV[1]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[2]

local message = redis.call('GET', messageKey)
if not message then
  return nil
end

local messageData = cjson.decode(message)
local queue = messageData.queue

local queueCurrentDequeuedKey = keyPrefix .. queue .. ':currentDequeued'
local envCurrentDequeuedKey = keyPrefix .. string.match(queue, "(.+):queue:") .. ':currentDequeued'

-- SADD first so we know if this dequeue is new (return 1) or a duplicate (return 0).
-- INCR runningCounter is gated on the new-membership result so re-dequeues don't inflate.
-- The alternative (lazy-init before SADD) was rejected because we need the SADD return
-- value to gate the INCR, and the lazy-init seed under SADD-first already reflects the
-- new membership. We compensate with the total-1 in the seed math below.
local addedDeq = redis.call('SADD', queueCurrentDequeuedKey, messageData.runId)
redis.call('SADD', envCurrentDequeuedKey, messageData.runId)

-- If CK + new addition, bump the runningCounter for the base queue (lazy init from ckIndex).
-- The counter tracks ONLY CK-variant currentDequeued — the read path adds the base
-- SCARD separately, so we exclude the base currentDequeued here. 24h TTL on init
-- bounds any drift from rolling-deploy v1/v2 overlap.
local baseQueue = string.match(queue, "(.-):ck:")
if baseQueue and addedDeq == 1 then
  local runningCounterKey = keyPrefix .. baseQueue .. ':runningCounter'
  if redis.call('EXISTS', runningCounterKey) == 0 then
    local ckIndexKey = keyPrefix .. baseQueue .. ':ckIndex'
    local total = 0
    local ownVariantSeen = false
    local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
    for _, v in ipairs(variants) do
      if v == queue then
        ownVariantSeen = true
      end
      total = total + tonumber(redis.call('SCARD', keyPrefix .. v .. ':currentDequeued') or '0')
    end
    -- Fast-path messages skip the variant zset and ckIndex entirely (see
    -- enqueueMessageCkTracked fast path). If our variant isn't in ckIndex, the loop
    -- missed its SCARD; add it manually. Either way, the SCARD we sum already
    -- reflects our just-SADD'd member, so subtract 1 before SETting (the INCR
    -- below will add it back).
    if not ownVariantSeen then
      total = total + tonumber(redis.call('SCARD', queueCurrentDequeuedKey) or '0')
    end
    redis.call('SET', runningCounterKey, math.max(0, total - 1), 'EX', counterTtl)
  end
  redis.call('INCR', runningCounterKey)
end

return message
      `,
    });

    defineCommand("acknowledgeMessage", {
      numberOfKeys: 10,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local workerQueueKey = KEYS[9]
local groupConcurrencyKey = KEYS[10]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageKeyValue = ARGV[3]
local removeFromWorkerQueue = ARGV[4]
local keyPrefix = ARGV[5]
${gatesLua}

local rawPayload = redis.call('GET', messageKey)

-- Remove the message from the message key
redis.call('DEL', messageKey)

-- Remove the message from the queue
local removedFromQueueZset = redis.call('ZREM', messageQueueKey, messageId)
redis.call('ZREM', envQueueKey, messageId)
if removedFromQueueZset == 1 then
  __gateQueuedDeltaRaw(keyPrefix, rawPayload, -1)
end

-- Rebalance the parent queues
local earliestMessage = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, messageQueueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], messageQueueName)
end

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, rawPayload, messageId)

-- Remove the message from the worker queue
if removeFromWorkerQueue == '1' then
  redis.call('LREM', workerQueueKey, 0, messageKeyValue)
end
${parkLua("return __wokenList()\n")}`,
    });

    defineCommand("nackMessage", {
      numberOfKeys: 9,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local groupConcurrencyKey = KEYS[9]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageData = ARGV[3]
local messageScore = tonumber(ARGV[4])
local keyPrefix = ARGV[5]
${gatesLua}

-- Update the message data
redis.call('SET', messageKey, messageData)

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, messageData, messageId)

-- Enqueue the message into the queue
local added = redis.call('ZADD', messageQueueKey, messageScore, messageId)
if added == 1 then
  __gateQueuedDeltaRaw(keyPrefix, messageData, 1)
end
redis.call('ZADD', envQueueKey, messageScore, messageId)

-- Rebalance the parent queues
local earliestMessage = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, messageQueueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], messageQueueName)
end
${parkLua("return __wokenList()\n")}`,
    });

    defineCommand("moveToDeadLetterQueue", {
      numberOfKeys: 10,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueue = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local deadLetterQueueKey = KEYS[9]
local groupConcurrencyKey = KEYS[10]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local keyPrefix = ARGV[3]
${gatesLua}

local rawPayload = redis.call('GET', messageKey)

-- Remove the message from the queue
local removedFromQueueZset = redis.call('ZREM', messageQueue, messageId)
redis.call('ZREM', envQueueKey, messageId)
if removedFromQueueZset == 1 then
  __gateQueuedDeltaRaw(keyPrefix, rawPayload, -1)
end

-- Rebalance the parent queues
local earliestMessage = redis.call('ZRANGE', messageQueue, 0, 0, 'WITHSCORES')
if #earliestMessage == 0 then
  redis.call('ZREM', masterQueueKey, messageQueueName)
else
  redis.call('ZADD', masterQueueKey, earliestMessage[2], messageQueueName)
end

-- Add the message to the dead letter queue
redis.call('ZADD', deadLetterQueueKey, tonumber(redis.call('TIME')[1]), messageId)

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, rawPayload, messageId)
${parkLua("return __wokenList()\n")}`,
    });

    // CK-aware acknowledge: rebalances CK index and master queue with :ck:* member
    defineCommand("acknowledgeMessageCk", {
      numberOfKeys: 10,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local workerQueueKey = KEYS[9]
local ckIndexKey = KEYS[10]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageKeyValue = ARGV[3]
local removeFromWorkerQueue = ARGV[4]
local ckWildcardName = ARGV[5]

-- Remove the message from the message key
redis.call('DEL', messageKey)

-- Remove the message from the CK-specific queue
redis.call('ZREM', messageQueueKey, messageId)
redis.call('ZREM', envQueueKey, messageId)

-- Rebalance CK index
local earliestInCkQueue = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliestInCkQueue == 0 then
  redis.call('ZREM', ckIndexKey, messageQueueName)
else
  redis.call('ZADD', ckIndexKey, earliestInCkQueue[2], messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestInCkIndex = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestInCkIndex == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestInCkIndex[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end

-- Update the concurrency keys
redis.call('SREM', queueCurrentConcurrencyKey, messageId)
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)

-- Remove the message from the worker queue
if removeFromWorkerQueue == '1' then
  redis.call('LREM', workerQueueKey, 0, messageKeyValue)
end
`,
    });

    // CK-aware nack: rebalances CK index and master queue with :ck:* member
    defineCommand("nackMessageCk", {
      numberOfKeys: 9,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueueKey = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local ckIndexKey = KEYS[9]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local messageData = ARGV[3]
local messageScore = tonumber(ARGV[4])
local ckWildcardName = ARGV[5]

-- Update the message data
redis.call('SET', messageKey, messageData)

-- Update the concurrency keys
redis.call('SREM', queueCurrentConcurrencyKey, messageId)
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)

-- Enqueue the message back into the CK-specific queue
redis.call('ZADD', messageQueueKey, messageScore, messageId)
redis.call('ZADD', envQueueKey, messageScore, messageId)

-- Rebalance CK index
local earliest = redis.call('ZRANGE', messageQueueKey, 0, 0, 'WITHSCORES')
if #earliest > 0 then
  redis.call('ZADD', ckIndexKey, earliest[2], messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end
`,
    });

    // CK-aware move to dead letter queue
    defineCommand("moveToDeadLetterQueueCk", {
      numberOfKeys: 10,
      lua: `
-- Keys:
local masterQueueKey = KEYS[1]
local messageKey = KEYS[2]
local messageQueue = KEYS[3]
local queueCurrentConcurrencyKey = KEYS[4]
local envCurrentConcurrencyKey = KEYS[5]
local queueCurrentDequeuedKey = KEYS[6]
local envCurrentDequeuedKey = KEYS[7]
local envQueueKey = KEYS[8]
local deadLetterQueueKey = KEYS[9]
local ckIndexKey = KEYS[10]

-- Args:
local messageId = ARGV[1]
local messageQueueName = ARGV[2]
local ckWildcardName = ARGV[3]

-- Remove the message from the CK-specific queue
redis.call('ZREM', messageQueue, messageId)
redis.call('ZREM', envQueueKey, messageId)

-- Rebalance CK index
local earliest = redis.call('ZRANGE', messageQueue, 0, 0, 'WITHSCORES')
if #earliest == 0 then
  redis.call('ZREM', ckIndexKey, messageQueueName)
else
  redis.call('ZADD', ckIndexKey, earliest[2], messageQueueName)
end

-- Rebalance master queue with ck:* member
local earliestIdx = redis.call('ZRANGE', ckIndexKey, 0, 0, 'WITHSCORES')
if #earliestIdx == 0 then
  redis.call('ZREM', masterQueueKey, ckWildcardName)
else
  redis.call('ZADD', masterQueueKey, earliestIdx[2], ckWildcardName)
end

-- Remove old-format entry from master queue (transition cleanup). Skipped when the
-- variant name IS the wildcard: a concurrency key of '*' produces a queue key identical
-- to the wildcard member, so an unguarded ZREM here deletes the entry the rebalance just
-- wrote and strands every concurrency key on this base queue.
if messageQueueName ~= ckWildcardName then
  redis.call('ZREM', masterQueueKey, messageQueueName)
end

-- Add the message to the dead letter queue
redis.call('ZADD', deadLetterQueueKey, tonumber(redis.call('TIME')[1]), messageId)

-- Update the concurrency keys
redis.call('SREM', queueCurrentConcurrencyKey, messageId)
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
`,
    });

    // Tracked variant: same as acknowledgeMessageCk, plus floored DECRs of the
    // per-base-queue lengthCounter (defensive — only fires when the ZREM actually
    // removed something) and runningCounter (when SREM currentDequeued actually
    // removed something).
    defineCommand("acknowledgeMessageCkTracked", {
      numberOfKeys: 13,
      lua: ckAcknowledgeLua(gatesLua, park),
    });

    // Tracked variant: same as nackMessageCk. SREM currentDequeued may DECR
    // runningCounter (floored); ZADD back to the variant zset INCRs
    // lengthCounter only when ZADD reported a new entry.
    defineCommand("nackMessageCkTracked", {
      numberOfKeys: 12,
      lua: ckNackLua(gatesLua, park),
    });

    // Tracked variant: same as moveToDeadLetterQueueCk. ZREM may DECR
    // lengthCounter (defensive); SREM currentDequeued may DECR runningCounter.
    defineCommand("moveToDeadLetterQueueCkTracked", {
      numberOfKeys: 13,
      lua: ckDeadLetterLua(gatesLua, park),
    });

    defineCommand("releaseConcurrency", {
      numberOfKeys: 6,
      lua: `
-- Keys:
local queueCurrentConcurrencyKey = KEYS[1]
local envCurrentConcurrencyKey = KEYS[2]
local queueCurrentDequeuedKey = KEYS[3]
local envCurrentDequeuedKey = KEYS[4]
local messageKey = KEYS[5]
local groupConcurrencyKey = KEYS[6]

-- Args:
local messageId = ARGV[1]
local keyPrefix = ARGV[2]
${gatesLua}

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, redis.call('GET', messageKey), messageId)
${parkLua("return __wokenList()\n")}`,
    });

    // Tracked variant: same as releaseConcurrency, with a floored DECR of the
    // base-queue runningCounter when SREM currentDequeued actually removed
    // something. Caller should only invoke this variant for CK queues — non-CK
    // queues should keep calling releaseConcurrency.
    defineCommand("releaseConcurrencyTracked", {
      numberOfKeys: 8,
      lua: `
-- Keys:
local queueCurrentConcurrencyKey = KEYS[1]
local envCurrentConcurrencyKey = KEYS[2]
local queueCurrentDequeuedKey = KEYS[3]
local envCurrentDequeuedKey = KEYS[4]
local runningCounterKey = KEYS[5]
local ckIndexKey = KEYS[6]
local groupConcurrencyKey = KEYS[7]
local messageKey = KEYS[8]

-- Args:
local messageId = ARGV[1]
local keyPrefix = ARGV[2]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[3]
${gatesLua}

-- Lazy-init runningCounter if missing (e.g. expired via 24h TTL). Runs BEFORE
-- the SREM so the seed captures pre-release state; the subsequent DECR accounts
-- for the message we're about to release. Without this, a release landing after
-- counter expiry would silently no-op the DECR and the next dequeue would seed
-- to post-release truth — bounded drift but inconsistent with nack/enqueue.
if redis.call('EXISTS', runningCounterKey) == 0 then
  local total = 0
  local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
  for _, v in ipairs(variants) do
    total = total + tonumber(redis.call('SCARD', keyPrefix .. v .. ':currentDequeued') or '0')
  end
  redis.call('SET', runningCounterKey, total, 'EX', counterTtl)
end

local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
local removedFromDequeued = redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)

if removedFromDequeued == 1 then
  if tonumber(redis.call('GET', runningCounterKey) or '0') > 0 then
    redis.call('DECR', runningCounterKey)
  end
end
__gatesRelease(keyPrefix, redis.call('GET', messageKey), messageId)
${parkLua("return __wokenList()\n")}`,
    });

    defineCommand("updateEnvironmentConcurrencyLimits", {
      numberOfKeys: 2,
      lua: `
-- Keys: envConcurrencyLimitKey, envConcurrencyLimitBurstFactorKey
local envConcurrencyLimitKey = KEYS[1]
local envConcurrencyLimitBurstFactorKey = KEYS[2]

-- Args: envConcurrencyLimit
local envConcurrencyLimit = ARGV[1]
local envConcurrencyLimitBurstFactor = ARGV[2]

redis.call('SET', envConcurrencyLimitKey, envConcurrencyLimit)
redis.call('SET', envConcurrencyLimitBurstFactorKey, envConcurrencyLimitBurstFactor)
      `,
    });

    defineCommand("markCompletedRunsForAck", {
      numberOfKeys: 1,
      lua: `
-- Keys:
local markedForAckKey = KEYS[1]

-- Args: alternating orgId, messageId pairs
local currentTime = tonumber(redis.call('TIME')[1]) * 1000

for i = 1, #ARGV, 2 do
    local orgId = ARGV[i]
    local messageId = ARGV[i + 1]
    local markedValue = orgId .. ':' .. messageId
    
    redis.call('ZADD', markedForAckKey, currentTime, markedValue)
end

return #ARGV / 2
      `,
    });

    defineCommand("checkStrandedMessage", {
      numberOfKeys: 6,
      lua: `
local messageKey = KEYS[1]
local queueCurrentConcurrencyKey = KEYS[2]
local queueKey = KEYS[3]
local workerQueueKey = KEYS[4]
local strandedSuspectsKey = KEYS[5]
-- The fast-path enqueue pushes to the message's own worker queue, which a legacy override can
-- differ from. Equal to workerQueueKey when there is no override.
local fastPathWorkerQueueKey = KEYS[6]

local messageId = ARGV[1]
local messageKeyValue = ARGV[2]
local suspectMember = ARGV[3]
local now = tonumber(ARGV[4])
local confirmAfterMs = tonumber(ARGV[5])
local retentionMs = tonumber(ARGV[6])
local maxWorkerQueueLength = tonumber(ARGV[7])

redis.call('ZREMRANGEBYSCORE', strandedSuspectsKey, '-inf', now - retentionMs)

local offQueue = redis.call('EXISTS', messageKey) == 1
  and redis.call('SISMEMBER', queueCurrentConcurrencyKey, messageId) == 1
  and not redis.call('ZSCORE', queueKey, messageId)

if not offQueue then
  redis.call('ZREM', strandedSuspectsKey, suspectMember)
  return { 0 }
end

-- LPOS is O(list length). "Not in the worker queue" needs a full scan, so a list too long to scan
-- is unknown (3), never stranded. Dropping the suspect restarts the confirmation window.
local workerQueueKeys = { workerQueueKey }
if fastPathWorkerQueueKey ~= workerQueueKey then
  workerQueueKeys[2] = fastPathWorkerQueueKey
end
for _, key in ipairs(workerQueueKeys) do
  local workerQueueLength = redis.call('LLEN', key)
  if workerQueueLength > maxWorkerQueueLength then
    redis.call('ZREM', strandedSuspectsKey, suspectMember)
    return { 3, workerQueueLength }
  end

  if redis.call('LPOS', key, messageKeyValue) then
    redis.call('ZREM', strandedSuspectsKey, suspectMember)
    return { 0 }
  end
end

redis.call('ZADD', strandedSuspectsKey, 'NX', now, suspectMember)
local firstSeen = tonumber(redis.call('ZSCORE', strandedSuspectsKey, suspectMember))
if now - firstSeen >= confirmAfterMs then
  return { 2 }
end
return { 1 }
      `,
    });

    defineCommand("getMarkedRunsForAck", {
      numberOfKeys: 1,
      lua: `
-- Keys:
local markedForAckKey = KEYS[1]

-- Args:
local maxCount = tonumber(ARGV[1] or '10')

-- Get the oldest marked runs
local markedRuns = redis.call('ZRANGE', markedForAckKey, 0, maxCount - 1, 'WITHSCORES')

local results = {}
for i = 1, #markedRuns, 2 do
    local markedValue = markedRuns[i]
    local score = markedRuns[i + 1]
    
    -- Parse orgId:messageId
    local colonIndex = string.find(markedValue, ':')
    if colonIndex then
        local orgId = string.sub(markedValue, 1, colonIndex - 1)
        local messageId = string.sub(markedValue, colonIndex + 1)
        
        table.insert(results, orgId)
        table.insert(results, messageId)
        table.insert(results, score)
    end
end

-- Remove the processed items
if #results > 0 then
    local itemsToRemove = {}
    for i = 1, #markedRuns, 2 do
        table.insert(itemsToRemove, markedRuns[i])
    end
    redis.call('ZREM', markedForAckKey, unpack(itemsToRemove))
end

return results
      `,
    });

    defineCommand("clearMessageFromConcurrencySets", {
      numberOfKeys: 6,
      lua: `
-- Keys:
local queueCurrentConcurrencyKey = KEYS[1]
local envCurrentConcurrencyKey = KEYS[2]
local queueCurrentDequeuedKey = KEYS[3]
local envCurrentDequeuedKey = KEYS[4]
local messageKey = KEYS[5]
local groupConcurrencyKey = KEYS[6]

-- Args:
local messageId = ARGV[1]
local keyPrefix = ARGV[2]
${gatesLua}

-- Update the concurrency keys. The groupConcurrency SREM mirrors the base SREM
-- unconditionally (no flag check) so a disabled flag still drains the group set.
local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)
__gatesRelease(keyPrefix, redis.call('GET', messageKey), messageId)
${parkLua("return __wokenList()\n")}`,
    });

    // Tracked variant of clearMessageFromConcurrencySets — see releaseConcurrencyTracked
    // for the contract. Only invoke for CK queues.
    defineCommand("clearMessageFromConcurrencySetsTracked", {
      numberOfKeys: 8,
      lua: `
-- Keys:
local queueCurrentConcurrencyKey = KEYS[1]
local envCurrentConcurrencyKey = KEYS[2]
local queueCurrentDequeuedKey = KEYS[3]
local envCurrentDequeuedKey = KEYS[4]
local runningCounterKey = KEYS[5]
local ckIndexKey = KEYS[6]
local groupConcurrencyKey = KEYS[7]
local messageKey = KEYS[8]

-- Args:
local messageId = ARGV[1]
local keyPrefix = ARGV[2]
-- TTL (seconds) applied to counter lazy-init SETs
local counterTtl = ARGV[3]
${gatesLua}

-- Lazy-init runningCounter if missing — see releaseConcurrencyTracked for rationale.
if redis.call('EXISTS', runningCounterKey) == 0 then
  local total = 0
  local variants = redis.call('ZRANGE', ckIndexKey, 0, -1)
  for _, v in ipairs(variants) do
    total = total + tonumber(redis.call('SCARD', keyPrefix .. v .. ':currentDequeued') or '0')
  end
  redis.call('SET', runningCounterKey, total, 'EX', counterTtl)
end

local removedFromCurrentConcurrency = redis.call('SREM', queueCurrentConcurrencyKey, messageId)
if removedFromCurrentConcurrency == 1 then
  redis.call('SREM', groupConcurrencyKey, messageId)
end
redis.call('SREM', envCurrentConcurrencyKey, messageId)
local removedFromDequeued = redis.call('SREM', queueCurrentDequeuedKey, messageId)
redis.call('SREM', envCurrentDequeuedKey, messageId)

if removedFromDequeued == 1 then
  if tonumber(redis.call('GET', runningCounterKey) or '0') > 0 then
    redis.call('DECR', runningCounterKey)
  end
end
__gatesRelease(keyPrefix, redis.call('GET', messageKey), messageId)
${parkLua("return __wokenList()\n")}`,
    });
    const missing = GATE_PARK_COMMANDS.filter((name) => !parkVariants.has(name));
    if (park && missing.length > 0) {
      throw new Error(`Gate parking leaves ${missing.join(", ")} unchanged`);
    }
  }
}

function safeJsonParse(rawMessage: string): unknown {
  try {
    return JSON.parse(rawMessage);
  } catch (_e) {
    return undefined;
  }
}

declare module "@internal/redis" {
  interface RedisCommander<Context> {
    enqueueMessage(
      //keys
      masterQueueKey: string,
      queue: string,
      messageKey: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      workerQueueKey: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      //args
      queueName: string,
      messageId: string,
      messageData: string,
      messageScore: string,
      messageKeyValue: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      currentTime: string,
      enableFastPath: string,
      keyPrefix: string,
      gatesEnabled: string,
      totalConcurrencyEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      metricsEnabled: string,
      callback?: Callback<[number, number[] | null]>
    ): Result<[number, number[] | null], Context>;

    enqueueMessageWithTtl(
      //keys
      masterQueueKey: string,
      queue: string,
      messageKey: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      ttlQueueKey: string,
      workerQueueKey: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      //args
      queueName: string,
      messageId: string,
      messageData: string,
      messageScore: string,
      ttlMember: string,
      ttlScore: string,
      messageKeyValue: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      currentTime: string,
      enableFastPath: string,
      keyPrefix: string,
      gatesEnabled: string,
      totalConcurrencyEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      metricsEnabled: string,
      callback?: Callback<[number, number[] | null]>
    ): Result<[number, number[] | null], Context>;

    expireTtlRuns(
      //keys
      ttlQueueKey: string,
      //args
      keyPrefix: string,
      currentTime: string,
      batchSize: string,
      shardCount: string,
      workerQueueKey: string,
      workerItemsKey: string,
      visibilityTimeoutMs: string,
      callback?: Callback<string[]>
    ): Result<string[], Context>;

    dequeueMessagesFromQueue(
      //keys
      childQueue: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      messageKeyPrefix: string,
      envQueueKey: string,
      masterQueueKey: string,
      ttlQueueKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      //args
      childQueueName: string,
      currentTime: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      keyPrefix: string,
      maxCount: string,
      gatesEnabled: string,
      totalConcurrencyEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      reconcileEnabled: string,
      reconcileScanCount: string,
      reconcileLockTtlSeconds: string,
      reconcileMaxPasses: string,
      workerQueueOverrides: string,
      workerQueueKeyPrefix: string,
      metricsEnabled: string,
      callback?: Callback<
        [string[] | null, number[] | null, number[] | null, [number, string] | null, string | null]
      >
    ): Result<
      [string[] | null, number[] | null, number[] | null, [number, string] | null, string | null],
      Context
    >;

    dequeueMessageFromWorkerQueueNonBlocking(
      numberOfKeys: number,
      ...workerQueueKeys: string[]
    ): Result<[string, number, number, number] | undefined, Context>;

    dequeueMessageFromKey(
      // keys
      messageKey: string,
      // args
      keyPrefix: string,
      callback?: Callback<string | null>
    ): Result<string | null, Context>;

    acknowledgeMessage(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      workerQueueKey: string,
      groupConcurrencyKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      messageKeyValue: string,
      removeFromWorkerQueue: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    clearMessageFromConcurrencySets(
      // keys
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      messageKey: string,
      groupConcurrencyKey: string,
      // args
      messageId: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    nackMessage(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      groupConcurrencyKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      messageData: string,
      messageScore: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    moveToDeadLetterQueue(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      deadLetterQueueKey: string,
      groupConcurrencyKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    releaseConcurrency(
      // keys
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      messageKey: string,
      groupConcurrencyKey: string,
      // args
      messageId: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    updateEnvironmentConcurrencyLimits(
      // keys
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      envConcurrencyLimit: string,
      envConcurrencyLimitBurstFactor: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    migrateLegacyMasterQueues(
      masterQueueKey: string,
      keyPrefix: string,
      ...queueNames: string[]
    ): Result<void, Context>;

    getMarkedRunsForAck(
      markedForAckKey: string,
      maxCount: string,
      callback?: Callback<string[]>
    ): Result<string[], Context>;

    checkStrandedMessage(
      messageKey: string,
      queueCurrentConcurrencyKey: string,
      queueKey: string,
      workerQueueKey: string,
      strandedSuspectsKey: string,
      fastPathWorkerQueueKey: string,
      messageId: string,
      messageKeyValue: string,
      suspectMember: string,
      nowMs: string,
      confirmAfterMs: string,
      retentionMs: string,
      maxWorkerQueueLength: string,
      callback?: Callback<[number, number?]>
    ): Result<[number, number?], Context>;

    // CK-aware commands
    acknowledgeMessageCk(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      workerQueueKey: string,
      ckIndexKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      messageKeyValue: string,
      removeFromWorkerQueue: string,
      ckWildcardName: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    nackMessageCk(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      ckIndexKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      messageData: string,
      messageScore: string,
      ckWildcardName: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    moveToDeadLetterQueueCk(
      // keys
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      deadLetterQueueKey: string,
      ckIndexKey: string,
      // args
      messageId: string,
      messageQueueName: string,
      ckWildcardName: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    // Tracked variants: maintain per-base-queue lengthCounter / runningCounter
    // for CK queues. See defineCommand bodies for details.
    enqueueMessageCkTracked(
      masterQueueKey: string,
      queue: string,
      messageKey: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      ckIndexKey: string,
      workerQueueKey: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      lengthCounterKey: string,
      baseQueueKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      queueName: string,
      messageId: string,
      messageData: string,
      messageScore: string,
      ckWildcardName: string,
      messageKeyValue: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      currentTime: string,
      enableFastPath: string,
      keyPrefix: string,
      counterTtl: string,
      totalConcurrencyEnabled: string,
      gatesEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      metricsEnabled: string,
      callback?: Callback<[number, number[] | null]>
    ): Result<[number, number[] | null], Context>;

    enqueueMessageWithTtlCkTracked(
      masterQueueKey: string,
      queue: string,
      messageKey: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      ttlQueueKey: string,
      ckIndexKey: string,
      workerQueueKey: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      lengthCounterKey: string,
      baseQueueKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      queueName: string,
      messageId: string,
      messageData: string,
      messageScore: string,
      ttlMember: string,
      ttlScore: string,
      ckWildcardName: string,
      messageKeyValue: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      currentTime: string,
      enableFastPath: string,
      keyPrefix: string,
      counterTtl: string,
      totalConcurrencyEnabled: string,
      gatesEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      metricsEnabled: string,
      callback?: Callback<[number, number[] | null]>
    ): Result<[number, number[] | null], Context>;

    dequeueMessagesFromCkQueueTracked(
      ckIndexKey: string,
      queueConcurrencyLimitKey: string,
      envConcurrencyLimitKey: string,
      envConcurrencyLimitBurstFactorKey: string,
      envCurrentConcurrencyKey: string,
      messageKeyPrefix: string,
      envQueueKey: string,
      masterQueueKey: string,
      ttlQueueKey: string,
      lengthCounterKey: string,
      runningCounterKey: string,
      groupConcurrencyKey: string,
      totalConcurrencyLimitKey: string,
      ckWildcardName: string,
      currentTime: string,
      defaultEnvConcurrencyLimit: string,
      defaultEnvConcurrencyBurstFactor: string,
      keyPrefix: string,
      maxCount: string,
      totalConcurrencyEnabled: string,
      gatesEnabled: string,
      concurrencyKeyLimitsEnabled: string,
      reconcileEnabled: string,
      reconcileScanCount: string,
      reconcileLockTtlSeconds: string,
      reconcileMaxPasses: string,
      gateSkipAheadMultiplier: string,
      workerQueueOverrides: string,
      workerQueueKeyPrefix: string,
      maxRunsPerKey: string,
      // The parking variant takes the park rate and longest park before metricsEnabled.
      ...tail:
        | [metricsEnabled: string]
        | [gateParkRate: string, gateParkMaxMs: string, metricsEnabled: string]
    ): Result<
      [
        string[] | null,
        number[] | null,
        number[] | null,
        number?,
        ([number, string] | null)?,
        number[]?,
      ],
      Context
    >;

    dequeueMessageFromKeyTracked(
      messageKey: string,
      keyPrefix: string,
      counterTtl: string,
      callback?: Callback<string | null>
    ): Result<string | null, Context>;

    acknowledgeMessageCkTracked(
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      workerQueueKey: string,
      ckIndexKey: string,
      lengthCounterKey: string,
      runningCounterKey: string,
      groupConcurrencyKey: string,
      messageId: string,
      messageQueueName: string,
      messageKeyValue: string,
      removeFromWorkerQueue: string,
      ckWildcardName: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    nackMessageCkTracked(
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      ckIndexKey: string,
      lengthCounterKey: string,
      runningCounterKey: string,
      groupConcurrencyKey: string,
      messageId: string,
      messageQueueName: string,
      messageData: string,
      messageScore: string,
      ckWildcardName: string,
      keyPrefix: string,
      counterTtl: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    moveToDeadLetterQueueCkTracked(
      masterQueueKey: string,
      messageKey: string,
      messageQueue: string,
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      envQueueKey: string,
      deadLetterQueueKey: string,
      ckIndexKey: string,
      lengthCounterKey: string,
      runningCounterKey: string,
      groupConcurrencyKey: string,
      messageId: string,
      messageQueueName: string,
      ckWildcardName: string,
      keyPrefix: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    expireTtlRunsTracked(
      ttlQueueKey: string,
      keyPrefix: string,
      currentTime: string,
      batchSize: string,
      shardCount: string,
      workerQueueKey: string,
      workerItemsKey: string,
      visibilityTimeoutMs: string,
      callback?: Callback<string[]>
    ): Result<string[], Context>;

    releaseConcurrencyTracked(
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      runningCounterKey: string,
      ckIndexKey: string,
      groupConcurrencyKey: string,
      messageKey: string,
      messageId: string,
      keyPrefix: string,
      counterTtl: string,
      callback?: Callback<void>
    ): Result<void, Context>;

    clearMessageFromConcurrencySetsTracked(
      queueCurrentConcurrencyKey: string,
      envCurrentConcurrencyKey: string,
      queueCurrentDequeuedKey: string,
      envCurrentDequeuedKey: string,
      runningCounterKey: string,
      ckIndexKey: string,
      groupConcurrencyKey: string,
      messageKey: string,
      messageId: string,
      keyPrefix: string,
      counterTtl: string,
      callback?: Callback<void>
    ): Result<void, Context>;
  }
}

type ParseRawMessageResult = [Error | null, OutputPayload | null];

function parseRawMessage(rawMessage: string): ParseRawMessageResult {
  const deserializedMessage = safeJsonParse(rawMessage);

  const message = OutputPayload.safeParse(deserializedMessage);

  // If the message is not valid, return the error to be logged
  // but also still return the deserialized message as the OutputPayload
  // to prevent forward compatibility issues
  if (!message.success) {
    return [message.error, deserializedMessage as OutputPayload];
  }

  return [null, message.data];
}
