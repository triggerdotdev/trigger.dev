import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import { Prisma, type TaskRun } from "@trigger.dev/database";
import { entryFromCreateRun } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import type { CreateFailedRunInput, CreateRunInput, TaskRunWithWaitpoint } from "../types.js";
import { runToPartition } from "../snapshotKeys.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { settleUnsettledRun, writeRunEntries } from "./entries.js";
import { ActiveRunStoreUnsupportedError, refuseOperations } from "./errors.js";
import { activeRunUnsettledStreamKeyForRun, activeRunWriteKeys } from "./keys.js";
import {
  activeRunRecordFromCreate,
  decodeActiveRunRecord,
  encodeActiveRunRecord,
} from "./record.js";
import { SNAPSHOT_BIRTH_LUA, UNSETTLED_ENTRY_LUA, WRITE_FRAME_LUA } from "./scripts.js";

const CREATE_RUN_SCRIPT = "activeRunCreateRunBeforeDeadline";

// KEYS: `activeRunWriteKeys(runId)`, then the run's unsettled stream. ARGV: run id, entry id,
// entry JSON, the deadline (epoch milliseconds), then the record's field-value list. A script that
// runs after its deadline by the server's clock writes nothing and answers `expired`: its caller
// may already have had an error. A held run id writes nothing and answers `held`; a created run
// answers its change sequence and the id of its unsettled stream entry.
const CREATE_RUN_LUA = `
${WRITE_FRAME_LUA}
${SNAPSHOT_BIRTH_LUA}
${UNSETTLED_ENTRY_LUA}
local runId, entryId, entryRaw = ARGV[1], ARGV[2], ARGV[3]
local now = redis.call('TIME')
if tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000) > tonumber(ARGV[4]) then
  return { 'expired' }
end
if redis.call('EXISTS', recordKey) == 1 then return { 'held' } end
removeRunLifetimes()
redis.call('HSET', recordKey, unpack(ARGV, 5))
writeBirthSnapshotEntry(entryId, entryRaw)
local unsettledId = listUnsettledRun(runId)
return { 'created', commitRunChange(runId, true), unsettledId }
`;

const CREATE_FAILED_RUN_SCRIPT = "activeRunCreateFailedRun";

// A run born final: `CREATE_RUN_LUA` without the birth entry, since a run that is never dequeued has
// no snapshot (nor residency marker). KEYS as `CREATE_RUN_LUA`'s; ARGV: run id, then the record's
// field-value list. `commitRunChange` records the pending change with the creation and lists the
// run for the outflow, its status being final.
const CREATE_FAILED_RUN_LUA = `
${WRITE_FRAME_LUA}
${UNSETTLED_ENTRY_LUA}
local runId = ARGV[1]
if redis.call('EXISTS', recordKey) == 1 then return { 'held' } end
removeRunLifetimes()
redis.call('HSET', recordKey, unpack(ARGV, 2))
local unsettledId = listUnsettledRun(runId)
return { 'created', commitRunChange(runId, true), unsettledId }
`;

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

// The detail names are the residency project's behaviour groups, so the change that serves a
// group removes its own refusal.
function unsupportedDetail(params: CreateRunInput): string | undefined {
  const { data } = params;
  // A Postgres run waitpoint, which this store does not hold.
  if (isSet(params.associatedWaitpoint)) return "associatedWaitpoint";
  if (isSet(data.parentTaskRunId) || isSet(data.rootTaskRunId)) return "parentAndChild";
  if (isSet(data.batchId)) return "batchMembership";
  if (
    isSet(data.idempotencyKey) ||
    isSet(data.idempotencyKeyExpiresAt) ||
    isSet(data.idempotencyKeyOptions)
  ) {
    return "idempotencyKeyFields";
  }
  if (isSet(data.delayUntil)) return "delayAndRescheduling";
  if (isSet(data.debounce)) return "debounce";
  // The reads find a run by its public id with the prefix removed.
  if (data.friendlyId !== `run_${data.id}`) return "friendlyId";
  // No write changes the organisation, and the write frame lists a final run with the record's.
  if (!data.organizationId) return "organizationId";
  return undefined;
}

// A run born final may be a child (its parent columns are written), and joins no batch until batch
// membership is served.
function unsupportedFailedDetail(params: CreateFailedRunInput): string | undefined {
  const { data } = params;
  if (isSet(params.associatedWaitpoint)) return "associatedWaitpoint";
  if (isSet(data.batchId)) return "batchMembership";
  if (data.friendlyId !== `run_${data.id}`) return "friendlyId";
  if (!data.organizationId) return "organizationId";
  return undefined;
}

// The client gives up on a reply after its command timeout, and its caller gets an error, while the
// script may still be queued on a stalled node and run later. A create therefore carries a deadline,
// half the command timeout after it is sent (by this process's clock), past which the script writes
// nothing: the other half is the margin for skew between this process's clock and the server's.
// With skew under the margin, a script that runs after its caller's error always finds the deadline
// passed. A slow reply before the timeout may be refused too; the caller then gets a retryable error
// and no run, as for a timeout.
const DEFAULT_COMMAND_TIMEOUT_MS = 1_000;
function createDeadlineMs(client: unknown): number {
  const options = (
    client as { options?: { commandTimeout?: number; redisOptions?: { commandTimeout?: number } } }
  ).options;
  const timeout =
    options?.redisOptions?.commandTimeout ?? options?.commandTimeout ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return Date.now() + Math.floor(timeout / 2);
}

// The error the run-ops Postgres store gives a create whose run id is taken. The engine maps it to
// a duplicate-key answer, on which the trigger path retries with the same run id. This store holds
// no one-time-use token record, so the target is always the id.
function heldRunError(runId: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (\`id\`): run ${runId} is already held`,
    {
      code: "P2002",
      clientVersion: Prisma.prismaVersion.client,
      meta: { modelName: "TaskRun", target: ["id"] },
    }
  );
}

export function createOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "createRun" | "createCancelledRun" | "createFailedRun"> {
  context.runner.define(CREATE_RUN_SCRIPT, CREATE_RUN_LUA);
  context.runner.define(CREATE_FAILED_RUN_SCRIPT, CREATE_FAILED_RUN_LUA);

  // The row a create wrote, decoded from the fields it sent.
  function writtenRow(fields: string[]) {
    const written: Record<string, string> = {};
    for (let i = 0; i + 1 < fields.length; i += 2) written[fields[i]] = fields[i + 1];
    return decodeActiveRunRecord(written);
  }

  // The entries are written after the record, in other slots. A failed write leaves the stream
  // entry for the repair reader and does not fail the create.
  async function settleRunEntries(row: TaskRun, unsettledId: string) {
    try {
      await writeRunEntries(context, row);
      await settleUnsettledRun(context, runToPartition(row.id), unsettledId);
    } catch (error) {
      context.logger.warn("ActiveRunStore left a run's entries to the repair reader", {
        runId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // `tx` and `organizationFlags` are not used: the routing store forwards no transaction to a
  // create, and the run is always born with its snapshots in this store only.
  async function createRun(params: CreateRunInput): Promise<TaskRunWithWaitpoint> {
    const detail = unsupportedDetail(params);
    if (detail) throw new ActiveRunStoreUnsupportedError("createRun", detail);

    const runId = params.data.id;
    const now = new Date();
    const { set: fields } = encodeActiveRunRecord(activeRunRecordFromCreate(params.data, now));

    // The birth entry as the snapshot decorator builds it for a redis-primary birth.
    const snapshot = {
      ...params.snapshot,
      snapshotMetadata: metadataWithSnapshotResidency(
        params.snapshot.snapshotMetadata,
        "redis-primary"
      ) as Prisma.InputJsonObject,
    };
    const entry = entryFromCreateRun(
      {
        id: params.snapshot.id ?? generateInternalId(),
        runId,
        createdAt: params.snapshot.createdAt ?? now,
      },
      snapshot
    );

    const reply = (await context.runner.write(
      runId,
      CREATE_RUN_SCRIPT,
      [...activeRunWriteKeys(runId), activeRunUnsettledStreamKeyForRun(runId)],
      // The deadline is taken once the write preflight has passed, so a slow preflight does not
      // use up the margin.
      () => [
        runId,
        entry.id,
        JSON.stringify(entry),
        String(createDeadlineMs(context.client)),
        ...fields,
      ]
    )) as string[];
    if (reply[0] === "expired") {
      throw new SnapshotWriteUnavailableError(
        runId,
        `${CREATE_RUN_SCRIPT} ran after its deadline`,
        {
          phase: "transaction",
        }
      );
    }
    if (reply[0] === "held") throw heldRunError(runId);

    params.onBirthResidency?.({
      runId,
      organizationId: params.snapshot.organizationId,
      residency: "redis-primary",
    });

    const row = writtenRow(fields);
    await settleRunEntries(row, reply[2]);
    return { ...row, associatedWaitpoint: null };
  }

  // `tx` is not read. The counterpart's create of a run that failed before it could start, with no
  // associated waitpoint: one script writes the final record, its pending change and the outflow's
  // mark; no snapshot, as today's writes no snapshot row for a run that is never dequeued.
  async function createFailedRun(params: CreateFailedRunInput): Promise<TaskRunWithWaitpoint> {
    const detail = unsupportedFailedDetail(params);
    if (detail) throw new ActiveRunStoreUnsupportedError("createFailedRun", detail);

    const runId = params.data.id;
    const { set: fields } = encodeActiveRunRecord(
      activeRunRecordFromCreate(params.data, new Date())
    );
    const reply = (await context.runner.write(
      runId,
      CREATE_FAILED_RUN_SCRIPT,
      [...activeRunWriteKeys(runId), activeRunUnsettledStreamKeyForRun(runId)],
      [runId, ...fields]
    )) as string[];
    if (reply[0] === "held") throw heldRunError(runId);

    const row = writtenRow(fields);
    await settleRunEntries(row, reply[2]);
    return { ...row, associatedWaitpoint: null };
  }

  return {
    createRun,
    createFailedRun,
    ...refuseOperations(["createCancelledRun"]),
  };
}
