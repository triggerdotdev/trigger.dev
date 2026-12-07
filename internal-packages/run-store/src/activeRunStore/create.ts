import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import { Prisma } from "@trigger.dev/database";
import { entryFromCreateRun } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import type { CreateRunInput, TaskRunWithWaitpoint } from "../types.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { ActiveRunStoreUnsupportedError, refuseOperations } from "./errors.js";
import { activeRunWriteKeys } from "./keys.js";
import {
  activeRunRecordFromCreate,
  decodeActiveRunRecord,
  encodeActiveRunRecord,
} from "./record.js";
import { SNAPSHOT_BIRTH_LUA, WRITE_FRAME_LUA } from "./scripts.js";

const CREATE_RUN_SCRIPT = "activeRunCreateRun";

// ARGV: run id, entry id, entry JSON, then the record's field-value list. A held run id writes
// nothing and answers `held`.
const CREATE_RUN_LUA = `
${WRITE_FRAME_LUA}
${SNAPSHOT_BIRTH_LUA}
local runId, entryId, entryRaw = ARGV[1], ARGV[2], ARGV[3]
if redis.call('EXISTS', recordKey) == 1 then return { 'held' } end
removeRunLifetimes()
redis.call('HSET', recordKey, unpack(ARGV, 4))
writeBirthSnapshotEntry(entryId, entryRaw)
return { 'created', commitRunChange(runId, true) }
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
  return undefined;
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

    const reply = (await context.runner.write(runId, CREATE_RUN_SCRIPT, activeRunWriteKeys(runId), [
      runId,
      entry.id,
      JSON.stringify(entry),
      ...fields,
    ])) as string[];
    if (reply[0] === "held") throw heldRunError(runId);

    params.onBirthResidency?.({
      runId,
      organizationId: params.snapshot.organizationId,
      residency: "redis-primary",
    });

    const written: Record<string, string> = {};
    for (let i = 0; i + 1 < fields.length; i += 2) written[fields[i]] = fields[i + 1];
    return { ...decodeActiveRunRecord(written), associatedWaitpoint: null };
  }

  return {
    createRun,
    ...refuseOperations(["createCancelledRun", "createFailedRun"]),
  };
}
