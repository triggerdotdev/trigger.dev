// A test-only stand-in for the active run record's outflow operations, in Redis. Never shipped; the
// active run record builds the real ones to the contract on `ActiveRunOutflowStore`. Every run's state
// is in Redis, so a second instance on the same Redis serves the same runs.
import { deserialize, serialize } from "node:v8";
import type { RedisClient } from "@internal/redis";
import type { TaskRun } from "@trigger.dev/database";
import { OUTFLOW_MARK_LUA, outflowMarkKey, outflowStreamKeyForRun } from "../outflowMark.js";
import type {
  ActiveRunOutflowStore,
  OutflowOverlapAnswer,
  OutflowRunRead,
  OutflowRunWaitpointRead,
} from "../outflowPass.js";
import { partitionTag, runToPartition } from "../snapshotKeys.js";

const tagOf = (runId: string) => partitionTag(runToPartition(runId));
/** The run's hash: `record` (the row, written with `node:v8`) and `seq` (the change sequence). */
export const standInRunKey = (runId: string) => `outflow-test:run:{${tagOf(runId)}}:${runId}`;
const pendingChangeKey = (runId: string) => `outflow-test:pending:{${tagOf(runId)}}:${runId}`;
/** The repairable entries: span id, parent span id, parent and batch, each in a slot of its own. */
export const standInEntryKeys = (runId: string) =>
  ["span", "parentSpan", "parent", "batch"].map((kind) => `outflow-test:entry:{${kind}:${runId}}`);
const RUN_LIST_KEY = "outflow-test:runs";

// KEYS: hash, mark, stream. ARGV: record, run id, organisation id.
const COMPLETE = `${OUTFLOW_MARK_LUA}
redis.call('HSET', KEYS[1], 'record', ARGV[1], 'seq', '1')
outflowSetMark(KEYS[2], KEYS[3], ARGV[2], ARGV[3])
return 1`;

// The cancel on change. KEYS: hash, mark, stream. ARGV: sequence read, record, run id, organisation id.
const CHANGE = `${OUTFLOW_MARK_LUA}
local seq = redis.call('HGET', KEYS[1], 'seq')
if not seq then
  return 'notHeld'
end
if seq ~= ARGV[1] then
  return 'retry'
end
redis.call('PERSIST', KEYS[1])
redis.call('HSET', KEYS[1], 'record', ARGV[2])
local next = redis.call('HINCRBY', KEYS[1], 'seq', 1)
outflowSetMark(KEYS[2], KEYS[3], ARGV[3], ARGV[4])
return tostring(next)`;

// KEYS: hash, pending change, mark, stream. ARGV: sequence, entry id, lifetime.
const OVERLAP = `${OUTFLOW_MARK_LUA}
local runKey, pendingKey, markKey, streamKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local seq, entryId, lifetimeMs = ARGV[1], ARGV[2], ARGV[3]
if redis.call('EXISTS', runKey) == 0 then
  outflowClearMark(markKey, streamKey, entryId)
  return 'notHeld'
end
if redis.call('HGET', runKey, 'seq') ~= seq then
  return 'changed'
end
if redis.call('EXISTS', pendingKey) == 1 then
  return 'pending'
end
redis.call('PEXPIRE', runKey, lifetimeMs)
outflowClearMark(markKey, streamKey, entryId)
return 'started'`;

// A lifetime and the sequence read together, so no change falls between them. KEYS: hash. Answers the
// sequence, or nil when the hash has no lifetime or is gone.
const LIFETIME_SEQ = `if redis.call('PTTL', KEYS[1]) < 0 then
  return false
end
return redis.call('HGET', KEYS[1], 'seq')`;

type StandInOp = "read" | "removeEntries" | "startOverlap";

export type OutflowRunRecordStandIn = ActiveRunOutflowStore & {
  /** A final-status write: the record at sequence 1, and the mark. */
  complete(run: TaskRun): Promise<void>;
  /** A change to a completed run, in one script: the cancel on change. Answers the new sequence. */
  change(runId: string, patch: Partial<TaskRun>): Promise<bigint>;
  setPendingChange(runId: string, on: boolean): Promise<void>;
  addEntries(runId: string): Promise<void>;
  /** Deletes the run's hash, standing for expiry. */
  drop(runId: string): Promise<void>;
  /** The record and sequence, without recording a call. */
  current(runId: string): Promise<{ run: TaskRun; changeSequence: bigint } | undefined>;
  calls: { op: StandInOp; runId: string }[];
  hooks: {
    before?: (op: StandInOp, runId: string) => Promise<void>;
    after?: (op: StandInOp, runId: string) => Promise<void>;
  };
  /**
   * Every run of the stand-in whose hash has a lifetime while the archive does not hold it at its
   * current sequence, or its own waitpoint reads pending.
   */
  findEarlyLifetimes(
    readArchive: (runId: string) => Promise<bigint | undefined>,
    readHold: OutflowRunWaitpointRead
  ): Promise<string[]>;
};

export function createOutflowRunRecordStandIn(
  redis: RedisClient,
  { overlapMs }: { overlapMs: number }
): OutflowRunRecordStandIn {
  const current = async (runId: string) => {
    const [record, seq] = await redis.hmgetBuffer(standInRunKey(runId), "record", "seq");
    if (!record || !seq) return undefined;
    return { run: deserialize(record) as TaskRun, changeSequence: BigInt(seq.toString()) };
  };

  const standIn: OutflowRunRecordStandIn = {
    calls: [],
    hooks: {},
    current,

    async readRunsForOutflow(runIds) {
      const reads = new Map<string, OutflowRunRead>();
      await Promise.all(
        runIds.map(async (runId) => {
          await standIn.hooks.before?.("read", runId);
          standIn.calls.push({ op: "read", runId });
          const read = await current(runId);
          reads.set(runId, read ? { kind: "held", ...read } : { kind: "notHeld" });
          await standIn.hooks.after?.("read", runId);
        })
      );
      return reads;
    },

    async removeEntries(runId) {
      await standIn.hooks.before?.("removeEntries", runId);
      standIn.calls.push({ op: "removeEntries", runId });
      let answer: { kind: "removed" } | { kind: "notHeld" } = { kind: "notHeld" };
      if ((await redis.exists(standInRunKey(runId))) === 1) {
        for (const key of standInEntryKeys(runId)) await redis.del(key);
        answer = { kind: "removed" };
      }
      await standIn.hooks.after?.("removeEntries", runId);
      return answer;
    },

    async startOverlap({ runId, changeSequence, entryId }) {
      await standIn.hooks.before?.("startOverlap", runId);
      standIn.calls.push({ op: "startOverlap", runId });
      const kind = (await redis.eval(
        OVERLAP,
        4,
        standInRunKey(runId),
        pendingChangeKey(runId),
        outflowMarkKey(runId),
        outflowStreamKeyForRun(runId),
        changeSequence.toString(),
        entryId,
        overlapMs
      )) as OutflowOverlapAnswer["kind"];
      await standIn.hooks.after?.("startOverlap", runId);
      return { kind };
    },

    async complete(run) {
      if (!run.organizationId) throw new Error(`run ${run.id} has no organization id`);
      await redis.eval(
        COMPLETE,
        3,
        standInRunKey(run.id),
        outflowMarkKey(run.id),
        outflowStreamKeyForRun(run.id),
        serialize(run),
        run.id,
        run.organizationId
      );
      await redis.sadd(RUN_LIST_KEY, run.id);
    },

    async change(runId, patch) {
      for (;;) {
        const read = await current(runId);
        if (!read) throw new Error(`run ${runId} is not held`);
        const run = { ...read.run, ...patch };
        const answer = (await redis.eval(
          CHANGE,
          3,
          standInRunKey(runId),
          outflowMarkKey(runId),
          outflowStreamKeyForRun(runId),
          read.changeSequence.toString(),
          serialize(run),
          runId,
          run.organizationId!
        )) as string;
        if (answer === "notHeld") throw new Error(`run ${runId} is not held`);
        if (answer !== "retry") return BigInt(answer);
      }
    },

    async setPendingChange(runId, on) {
      if (on) await redis.set(pendingChangeKey(runId), "1");
      else await redis.del(pendingChangeKey(runId));
    },

    async addEntries(runId) {
      for (const key of standInEntryKeys(runId)) await redis.set(key, runId);
    },

    async drop(runId) {
      await redis.del(standInRunKey(runId));
    },

    async findEarlyLifetimes(readArchive, readHold) {
      const early: string[] = [];
      for (const runId of await redis.smembers(RUN_LIST_KEY)) {
        const seq = (await redis.eval(LIFETIME_SEQ, 1, standInRunKey(runId))) as string | null;
        if (seq === null) continue;
        if ((await readArchive(runId)) !== BigInt(seq) || (await readHold(runId)) === "pending") {
          early.push(runId);
        }
      }
      return early;
    },
  };
  return standIn;
}
