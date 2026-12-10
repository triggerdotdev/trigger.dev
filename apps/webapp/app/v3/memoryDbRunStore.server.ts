import {
  ActiveRunStore,
  ActiveRunWriteCheckRefusedError,
  type ActiveRunStoreOptions,
} from "@internal/run-store";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import { metricsRegister } from "~/metrics.server";
import {
  createSnapshotConnection,
  isWriteCheckRefusal,
} from "./utils/snapshotStoreConnection.server";
import { createActiveRunStoreMetrics } from "./utils/snapshotStoreMetrics.server";

type CompletedWaitpointsResolver = NonNullable<
  ActiveRunStoreOptions["resolveCompletedWaitpointsWithContext"]
>;

type MemoryDbRunStoreConnection = {
  client: ActiveRunStoreOptions["client"];
  ready: () => Promise<void>;
};

type MemoryDbRunStorePlace = { store: ActiveRunStore; connection: MemoryDbRunStoreConnection };

type MemoryDbHookConnection = Pick<
  ReturnType<typeof createSnapshotConnection>,
  "ready" | "beforeCommand"
>;

/**
 * The store's `beforeCommand`, as `buildPlace` gives it: each command waits only for the client it
 * is sent on, so a replica client that cannot connect stops only the reads sent to it, and a write
 * first passes the snapshot store's write check on the primary.
 */
export function memoryDbBeforeCommand(
  primary: MemoryDbHookConnection,
  replica: MemoryDbHookConnection
): NonNullable<ActiveRunStoreOptions["beforeCommand"]> {
  return async (kind) => {
    if (kind === "replicaRead") {
      await replica.ready();
      return;
    }
    await primary.ready();
    if (kind === "write") {
      // The snapshot store's write check: noeviction on every primary that answers, and the
      // protocol marker. An answer that refuses writes is told apart from no answer.
      try {
        await primary.beforeCommand("prepare");
      } catch (error) {
        if (isWriteCheckRefusal(error)) throw new ActiveRunWriteCheckRefusedError(error);
        throw error;
      }
    }
  };
}

type ActiveRunStoreMethod = {
  [K in keyof ActiveRunStore]: ActiveRunStore[K] extends (...args: never[]) => unknown ? K : never;
}[keyof ActiveRunStore];

// Every method of the store, so the facade forwards each one. The type refuses a missing or extra
// name.
const ACTIVE_RUN_STORE_METHODS: Record<ActiveRunStoreMethod, true> = {
  getWaitpointKeyScope: true,
  getWaitpointKeyScopes: true,
  runInWaitpointKeyTransaction: true,
  runInTransaction: true,
  createRun: true,
  createCancelledRun: true,
  createFailedRun: true,
  startAttempt: true,
  completeAttemptSuccess: true,
  recordRetryOutcome: true,
  requeueRun: true,
  recordBulkActionMembership: true,
  markRunWaitpointsOnStore: true,
  cancelRun: true,
  failRunPermanently: true,
  expireRun: true,
  expireRunsBatch: true,
  lockRunToWorker: true,
  parkPendingVersion: true,
  promotePendingVersionRuns: true,
  expireParkedRun: true,
  suspendForCheckpoint: true,
  resumeFromCheckpoint: true,
  rescheduleRun: true,
  enqueueDelayedRun: true,
  rewriteDebouncedRun: true,
  updateMetadata: true,
  clearIdempotencyKey: true,
  pushTags: true,
  pushRealtimeStream: true,
  findRun: true,
  findRunOrThrow: true,
  findRunOnPrimary: true,
  findRuns: true,
  findRunsByIds: true,
  findRunsByIdempotencyKeys: true,
  createBatchTaskRunItem: true,
  findLatestExecutionSnapshot: true,
  findExecutionSnapshot: true,
  findManyExecutionSnapshots: true,
  createExecutionSnapshot: true,
  readSnapshotRoute: true,
  settlePendingUnit: true,
  findSnapshotCompletedWaitpointIds: true,
  findSnapshotCompletedWaitpointIdsWithPresence: true,
  findWaitpointConnectedRunIds: true,
  blockRunWithWaitpointEdges: true,
  countPendingWaitpoints: true,
  countPendingWaitpointsWithPresence: true,
  createWaitpoint: true,
  upsertWaitpoint: true,
  findWaitpoint: true,
  findWaitpointOnPrimary: true,
  findManyWaitpoints: true,
  updateWaitpoint: true,
  markWaitpointCompleted: true,
  forWaitpointCompletion: true,
  findManyTaskRunWaitpoints: true,
  deleteManyTaskRunWaitpoints: true,
  findTaskRunAttempt: true,
  createTaskRunCheckpoint: true,
  findTaskRunCheckpointById: true,
  createStateHeldCheckpoint: true,
  markBatchWaitpointOnStore: true,
  createBatchTaskRun: true,
  updateBatchTaskRun: true,
  findBatchTaskRunById: true,
  findBatchTaskRunOptionsById: true,
  findBatchTaskRunByFriendlyId: true,
  findBatchTaskRunByIdempotencyKey: true,
  updateManyBatchTaskRun: true,
  countBatchTaskRunItems: true,
  upsertWaitpointTag: true,
  findManyWaitpointTags: true,
  readRunForFeed: true,
  readRunsForOutflow: true,
  removeEntries: true,
  startOverlap: true,
};

/**
 * The store as its holders see it, built on first use: the first method call or read of
 * `primaryReadClient` builds the one store, and every later one uses it. Holding it (the run store
 * registers it, the runs replication boot keeps it as its reader) builds nothing, so a process with
 * no organisation enrolled makes no client, socket or timer. As the waitpoint store's facade.
 */
function lazyActiveRunStore(build: () => ActiveRunStore): ActiveRunStore {
  let store: ActiveRunStore | undefined;
  const resolve = () => (store ??= build());
  const forwarders = new Map<string, (...args: unknown[]) => unknown>();
  // The prototype answers `constructor` and `instanceof` as the store does.
  return new Proxy(Object.create(ActiveRunStore.prototype) as ActiveRunStore, {
    get(target, property, receiver) {
      // The store compares a read's client with this marker, so it is the built store's own.
      if (property === "primaryReadClient") return resolve().primaryReadClient;
      if (typeof property === "string" && Object.hasOwn(ACTIVE_RUN_STORE_METHODS, property)) {
        let forwarder = forwarders.get(property);
        if (!forwarder) {
          forwarder = (...args: unknown[]) => {
            const built = resolve();
            return Reflect.apply(Reflect.get(built, property), built, args);
          };
          forwarders.set(property, forwarder);
        }
        return forwarder;
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/**
 * Built once per process (see `place`) when `RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED` is "1", split
 * mode is on and the snapshot store's URL and both run-ops URLs are set; `undefined` otherwise,
 * which `singleton` evaluates again on the next call. Building makes no client, so it sends no
 * command, opens no socket and arms no timer: the store builds its clients on first use (see
 * `lazyActiveRunStore`), and the repair reader's connection builds the primary's when it reads
 * `client`. Each connection makes its client once, so the store and the repair reader share it.
 */
function buildPlace(): MemoryDbRunStorePlace | undefined {
  const endpoint = env.RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL;
  if (
    env.RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED !== "1" ||
    !env.RUN_OPS_SPLIT_ENABLED ||
    !endpoint ||
    !env.RUN_OPS_DATABASE_URL ||
    !env.RUN_OPS_LEGACY_DATABASE_URL
  ) {
    return undefined;
  }
  const onError = (error: Error) => logger.error("MemoryDB run store connection error", { error });
  // A command in flight when its connection drops fails with an unknown outcome instead of being
  // sent again, so a write script never applies twice.
  const primary = createSnapshotConnection(endpoint, { onError, resendUnansweredCommands: false });
  const replica = createSnapshotConnection(endpoint, {
    onError,
    scaleReads: "slave",
    resendUnansweredCommands: false,
  });
  // Built on first use, as the snapshot store runtime builds its own. Dynamic: the run store
  // singleton imports this module, and the boot that reads it must not load a database client.
  let completedWaitpoints: Promise<CompletedWaitpointsResolver> | undefined;
  const resolveCompletedWaitpointsWithContext: CompletedWaitpointsResolver = async (
    args,
    context
  ) => {
    completedWaitpoints ??= (async () => {
      const [
        { runStore },
        { prisma },
        { createStoreRunCompletedWaitpointResolver },
        { waitpointStoreEnabled },
      ] = await Promise.all([
        import("~/v3/runStore.server"),
        import("~/db.server"),
        import("@internal/run-engine"),
        import("~/v3/engineOrganizationFlags.server"),
      ]);
      return createStoreRunCompletedWaitpointResolver(runStore, prisma, waitpointStoreEnabled);
    })().catch((error) => {
      completedWaitpoints = undefined;
      throw error;
    });
    return (await completedWaitpoints)(args, context);
  };

  const store = lazyActiveRunStore(() => {
    // The write check reads the snapshot store's protocol marker through this store; no command.
    primary.getStore();
    return new ActiveRunStore({
      client: primary.getClient(),
      replicaClient: replica.getClient(),
      beforeCommand: memoryDbBeforeCommand(primary, replica),
      logger,
      resolveCompletedWaitpointsWithContext,
      overlapTtlMs: env.RUN_ENGINE_ACTIVE_RUN_STORE_OVERLAP_TTL_MS,
      // Its own singleton: a place built again in the same process must not register it twice.
      metrics: singleton("ActiveRunStoreMetrics", () =>
        createActiveRunStoreMetrics(metricsRegister)
      ),
    });
  });
  return {
    store,
    connection: {
      get client() {
        return primary.getClient();
      },
      ready: primary.ready,
    },
  };
}

function place(): MemoryDbRunStorePlace | undefined {
  return singleton("MemoryDbRunStore", buildPlace);
}

/**
 * The process's MemoryDB run store: one per process, the same object on every call, or `undefined`
 * where it is not configured. The `runStore` singleton passes it to `buildRunStore` as its MemoryDB
 * store, and the runs replication boot reads it as the feed's reader.
 */
export function memoryDbRunStore(): ActiveRunStore | undefined {
  return place()?.store;
}

/** The store's primary connection, for its repair reader; `undefined` where there is no store. */
export function memoryDbRunStoreConnection(): MemoryDbRunStoreConnection | undefined {
  return place()?.connection;
}
