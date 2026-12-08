import type { RedisClient } from "@internal/redis";
import type { Logger } from "@trigger.dev/core/logger";
import { isReadReplicaClient } from "../readReplicaClient.js";
import type { RedisSnapshotStore } from "../redisSnapshotStore.js";
import type { TaskRunExecutionSnapshotStoreOptions } from "../taskRunExecutionSnapshotStore.js";
import type { ReadClient, RunStore } from "../types.js";
import type { ActiveRunUnit } from "./activeRunWrite.js";
import type {
  ActiveRunBeforeCommand,
  ActiveRunScriptRunner,
  ActiveRunStoreMetrics,
} from "./scriptRunner.js";

/** Every operation of the interface; `primaryReadClient` is the class's own getter. */
export type RunStoreOperations = Omit<RunStore, "primaryReadClient">;

/** The snapshot store's reads, and none of its writes, so no write of it is reachable here. */
type ActiveRunSnapshotReader = Pick<
  RedisSnapshotStore,
  | "getLatest"
  | "findById"
  | "getSinceCreatedAt"
  | "getSnapshotWaitpointIds"
  | "getSnapshotCompletedWaitpoints"
  | "readCheckpoint"
>;

/** What every operation module of the active run store is built from. */
export type ActiveRunStoreContext = {
  client: RedisClient;
  /** The replica side of the reads: `client` when the store was given no replica client. */
  replicaClient: RedisClient;
  runner: ActiveRunScriptRunner;
  primaryReadClient: ReadClient;
  /** How a read answers a run this store does not hold (see `notHeldAnswer.ts`). */
  notHeldAnswer: "notFound" | "error";
  logger: Logger;
  snapshotReader: ActiveRunSnapshotReader;
  resolveCompletedWaitpointsWithContext: TaskRunExecutionSnapshotStoreOptions["resolveCompletedWaitpointsWithContext"];
  /** The store's readiness hook, for a direct client command that can be an operation's first. */
  beforeCommand?: ActiveRunBeforeCommand;
  /** Counts the writes this store refused before they applied. */
  metrics?: ActiveRunStoreMetrics;
  /** Set only in the context of a transaction unit's store (see `transactionUnit.ts`). */
  unit?: ActiveRunUnit;
};

/**
 * The connection a read uses for the client its caller passed, as the run-ops Postgres store reads
 * `client ?? readOnlyPrisma` and the routing store feeds it: the store's `primaryReadClient` reads
 * the primary; no client, or a client branded as a read replica, reads the replica side; any other
 * client (a writer or a transaction passed to the store directly) reads the primary.
 *
 * Every run-record read of this store takes its client from here, except `findRunOnPrimary`, which
 * always reads the primary. The snapshot block's reads use the primary and do not use it. Every
 * script runs on `context.client`, so a read inside a write reads the primary. `readFrom` is the
 * side the rule chose, also when no separate replica client was given.
 */
export function readTarget(
  context: ActiveRunStoreContext,
  client: unknown
): { redis: RedisClient; readFrom: "primary" | "replica" } {
  if (client === context.primaryReadClient) return { redis: context.client, readFrom: "primary" };
  if (client === undefined || client === null || isReadReplicaClient(client)) {
    return { redis: context.replicaClient, readFrom: "replica" };
  }
  return { redis: context.client, readFrom: "primary" };
}
