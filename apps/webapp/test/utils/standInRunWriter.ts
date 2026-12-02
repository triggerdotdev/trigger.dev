import type { RedisClient } from "@internal/redis";
import {
  PENDING_CHANGE_LUA,
  parsePendingChange,
  partitionTag,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
  runToPartition,
  type ActiveRunFeedRead,
  type ActiveRunFeedReader,
} from "@internal/run-store";
import type { TaskRun } from "@trigger.dev/database";

// Every script takes KEYS = the run's record, its pending change hash and its partition's index.

const CREATE = `${PENDING_CHANGE_LUA}
if redis.call('EXISTS', KEYS[1]) == 1 then return 'exists' end
redis.call('HSET', KEYS[1], 'row', ARGV[2], 'seq', '1')
feedRecordPendingChange(KEYS[2], KEYS[3], ARGV[1], '1', true)
return '1'`;

const WRITE = `${PENDING_CHANGE_LUA}
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
redis.call('PERSIST', KEYS[1])
redis.call('HINCRBY', KEYS[1], 'seq', 1)
local seq = redis.call('HGET', KEYS[1], 'seq')
redis.call('HSET', KEYS[1], 'row', ARGV[2])
feedRecordPendingChange(KEYS[2], KEYS[3], ARGV[1], seq, false)
return seq`;

const START_OVERLAP = `${PENDING_CHANGE_LUA}
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
if feedHasPendingChange(KEYS[2]) then return 'pending' end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 'started'`;

const READ_FOR_FEED = `${PENDING_CHANGE_LUA}
local row = redis.call('HGET', KEYS[1], 'row')
return { row and '1' or '0', row or '', redis.call('HGETALL', KEYS[2]) }`;

const READ_RUN = `${PENDING_CHANGE_LUA}
local row = redis.call('HGET', KEYS[1], 'row')
if not row then return { '0', '', '' } end
return { '1', row, redis.call('HGET', KEYS[1], 'seq') }`;

// shortcut: fixed list of TaskRun DateTime fields, update it when the schema adds one
const DATE_FIELDS = [
  "createdAt",
  "updatedAt",
  "startedAt",
  "executedAt",
  "completedAt",
  "lockedAt",
  "delayUntil",
  "queuedAt",
  "expiredAt",
  "queueTimestamp",
  "logsDeletedAt",
  "idempotencyKeyExpiresAt",
] as const;

function recordKey(runId: string): string {
  return `standin:run:{${partitionTag(runToPartition(runId))}}:${runId}`;
}

function toTaskRun(row: string): TaskRun {
  const run = JSON.parse(row) as Record<string, unknown>;
  for (const field of DATE_FIELDS) {
    const value = run[field];
    if (typeof value === "string") run[field] = new Date(value);
  }
  return run as TaskRun;
}

/**
 * Test-only stand-in for the active run record: it writes run records in today's run-row shape to
 * MemoryDB and records the ClickHouse feed's pending change in the same script as each write.
 */
export class StandInRunWriter implements ActiveRunFeedReader {
  readonly #redis: RedisClient;
  readonly #overlapMs: number;

  constructor(options: { redis: RedisClient; overlapMs: number }) {
    this.#redis = options.redis;
    this.#overlapMs = options.overlapMs;
  }

  async create(run: TaskRun): Promise<bigint | "exists"> {
    const reply = await this.#eval(CREATE, run.id, JSON.stringify(run));
    return reply === "exists" ? "exists" : BigInt(reply as string);
  }

  async write(run: TaskRun): Promise<bigint | "missing"> {
    const reply = await this.#eval(WRITE, run.id, JSON.stringify(run));
    return reply === "missing" ? "missing" : BigInt(reply as string);
  }

  async startOverlap(runId: string): Promise<"started" | "pending" | "missing"> {
    return (await this.#eval(START_OVERLAP, runId, String(this.#overlapMs))) as
      | "started"
      | "pending"
      | "missing";
  }

  async readRunForFeed(runId: string): Promise<ActiveRunFeedRead> {
    const [hasRow, row, fields] = (await this.#eval(READ_FOR_FEED, runId)) as [
      string,
      string,
      string[],
    ];
    const pending = parsePendingChange(fields);
    if (!pending) return { kind: "noPendingChange" };
    if (hasRow !== "1") return { kind: "noRun", pending };
    return { kind: "pending", run: toTaskRun(row), pending };
  }

  async readRun(runId: string): Promise<{ run: TaskRun; changeSequence: bigint } | undefined> {
    const [hasRow, row, seq] = (await this.#eval(READ_RUN, runId)) as [string, string, string];
    if (hasRow !== "1") return undefined;
    return { run: toTaskRun(row), changeSequence: BigInt(seq) };
  }

  #eval(script: string, runId: string, ...args: string[]): Promise<unknown> {
    return this.#redis.eval(
      script,
      3,
      recordKey(runId),
      pendingChangeKey(runId),
      pendingChangeIndexKeyForRun(runId),
      runId,
      ...args
    );
  }
}
