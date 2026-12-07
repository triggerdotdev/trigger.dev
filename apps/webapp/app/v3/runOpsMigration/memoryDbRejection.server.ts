import {
  MEMORYDB_SHARD_KEY,
  MEMORYDB_UNSUPPORTED_GROUPS,
  type MemoryDbBehaviourGroup,
} from "@internal/run-store";
import { BatchId, generateRunOpsIdV2, resolveShard } from "@trigger.dev/core/v3/isomorphic";
import { runStoreRoutesByShard } from "~/v3/runStore.server";
import { ServiceValidationError } from "~/v3/services/common.server";

// A trigger or batch that a run stored in MemoryDB cannot serve yet. No status of its own: each
// route answers it as it answers any other ServiceValidationError.
export class MemoryDbTriggerRejected extends ServiceValidationError {
  constructor(
    message: string,
    readonly groups: readonly MemoryDbBehaviourGroup[]
  ) {
    super(message);
    this.name = "MemoryDbTriggerRejected";
  }
}

// True for an id on `m` when the run store is the routing store, as `isMemoryDbParent` decides.
// Otherwise the run store is one Postgres store and every request keeps the answer it gets today.
function namesMemoryDb(id: string): boolean {
  return resolveShard(id) === MEMORYDB_SHARD_KEY && runStoreRoutesByShard;
}

// Refuses a child of a MemoryDB parent that needs a behaviour group the store does not serve yet.
// Reads only its arguments and the store check: any other parent returns at once.
export function refuseUnsupportedMemoryDbChild(args: {
  parentRun: { id: string; friendlyId: string };
  keyed: boolean;
  token: boolean;
  delayed: boolean;
  debounced: boolean;
  isIdempotencyFlagOn?: () => boolean;
  unsupportedGroups?: readonly MemoryDbBehaviourGroup[];
}): void {
  if (!namesMemoryDb(args.parentRun.id)) {
    return;
  }

  const unsupported = args.unsupportedGroups ?? MEMORYDB_UNSUPPORTED_GROUPS;
  // Unbound until the residency project's idempotency-flag read is passed in; off keeps keyed and token children refused.
  const isIdempotencyFlagOn = args.isIdempotencyFlagOn ?? (() => false);

  // What this child needs, in the order a refusal names them.
  const needs: Record<MemoryDbBehaviourGroup, boolean> = {
    parentAndChild: true,
    batchMembership: false,
    idempotencyKeyFields: args.keyed || args.token,
    // A debounce delay is also the child's initial delay.
    delayAndRescheduling: args.delayed || args.debounced,
    debounce: args.debounced,
  };
  // A group the store serves can still be refused by its flag; read only when the list allows it.
  const refusedByFlag: Partial<Record<MemoryDbBehaviourGroup, () => boolean>> = {
    idempotencyKeyFields: () => !isIdempotencyFlagOn(),
  };

  const groups = (Object.keys(needs) as MemoryDbBehaviourGroup[]).filter(
    (group) => needs[group] && (unsupported.includes(group) || (refusedByFlag[group]?.() ?? false))
  );

  if (groups.length > 0) {
    throw new MemoryDbTriggerRejected(
      `Cannot trigger a child of run ${args.parentRun.friendlyId}: runs stored in MemoryDB do not support ${groups.join(", ")} yet`,
      groups
    );
  }
}

// Refuses every batch whose id names MemoryDB, until the batches migration admits one. Reads only the id
// and the store check.
export function refuseMemoryDbBatch(batchFriendlyId: string): void {
  if (namesMemoryDb(batchFriendlyId)) {
    throw new MemoryDbTriggerRejected(
      `Cannot create batch ${batchFriendlyId}: batches of runs stored in MemoryDB are not supported yet`,
      []
    );
  }
}

// Refuses a batch of a MemoryDB parent before its id is minted: the batch inherits the parent's
// store, so its id would name MemoryDB. Reads only the id and the store check.
export function refuseMemoryDbParentBatch(parentRunFriendlyId: string | undefined): void {
  if (parentRunFriendlyId && namesMemoryDb(parentRunFriendlyId)) {
    refuseMemoryDbBatch(BatchId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY)));
  }
}
