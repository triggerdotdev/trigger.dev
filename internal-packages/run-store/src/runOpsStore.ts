import type {
  BatchTaskRun,
  BatchTaskRunItemStatus,
  Prisma,
  PrismaClientOrTransaction,
  TaskRun,
  TaskRunStatus,
  WaitpointTag,
} from "@trigger.dev/database";
import {
  resolveShard as coreResolveShard,
  type Residency,
  type ShardKey,
} from "@trigger.dev/core/v3/isomorphic";
import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type {
  ClearIdempotencyKeyInput,
  CompletionSnapshotInput,
  CreateBatchTaskRunData,
  CreateCancelledRunInput,
  CreateExecutionSnapshotInput,
  CreateFailedRunInput,
  CreateRunInput,
  ExpireSnapshotInput,
  ForWaitpointCompletionContext,
  IdempotencyKeyRunMatch,
  LatestExecutionSnapshotRead,
  LatestExecutionSnapshotReadOptions,
  LockedRun,
  LockRunData,
  PromotePendingVersionArgs,
  ReadClient,
  RescheduleSnapshotInput,
  RewriteDebouncedRunData,
  RunStore,
  StateHeldCheckpointInput,
  TaskRunWithWaitpoint,
  WaitpointColocationOptions,
} from "./types.js";
import { Logger } from "@trigger.dev/core/logger";
import {
  snapshotResidencyFromMetadata,
  type SnapshotReadContext,
  type SnapshotRoute,
  type SnapshotRouteWire,
} from "./snapshotResidency.js";
import { isReadReplicaClient } from "./readReplicaClient.js";
import { CONNECTED_RUNS_LIMIT } from "./PostgresRunStore.js";
import { noopRoutingStoreMetrics, type RoutingStoreMetrics } from "./routingStoreMetrics.js";

import { boundedIn } from "@trigger.dev/database";

// The two reserved gen-1 shard keys. They are multi-char, so a gen-2 single-char shard key can
// never collide with them.
const NEW_SHARD: ShardKey = "new";
const LEGACY_SHARD: ShardKey = "legacy";
// The routing key of the MemoryDB store, which no Postgres shard may use.
export const MEMORYDB_SHARD_KEY: ShardKey = "m";
// The archive's reserved key. It is multi-char, so no id resolves to it.
const ARCHIVE_SHARD: ShardKey = "archive";

/**
 * Run-ops routing substrate for the TaskRun-core method group. Implements {@link RunStore} over a
 * map from shard key to store, selecting one by `resolveShard` (gen-2 id→its shard char, gen-1
 * run-ops id→NEW, cuid→LEGACY). The compat constructor holds the two gen-1 shards — a NEW store (the
 * dedicated run-ops DB, where new runs are born) and a LEGACY store (the control-plane DB).
 * Inert until the injecting seam wires it in under `isSplitEnabled()`; reads no flag here.
 *
 * Two shard keys MAY resolve to one store only through a declared `aliasOf`. #distinctStores then
 * holds one entry per database, so a sum never counts a database twice. An undeclared duplicate
 * store is still a configuration error.
 *
 * #probeOrder and #precedence each list one key per distinct store. At two shards they are exact
 * reverses. At N they are not: both put gen-2 shards last, so a probe finds the gen-1 pair first
 * and a merge lets a gen-2 shard win. A probe MUST iterate #probeOrder and a merge MUST iterate
 * #precedence.
 */
/**
 * An id resolved to a shard key the topology has no store for. Typed so a caller above the
 * router can answer a 4xx instead of letting a routing failure surface as a 5xx: these ids
 * arrive as URL parameters, and `resolveShard` is pure id-shape, so any gen-2 shaped id names
 * a shard char whether or not one is configured.
 */
export class UnknownShardKey extends Error {
  readonly shardKey: string;
  readonly configured: string[];

  constructor(shardKey: string, configured: string[], subject?: string) {
    super(
      subject === undefined
        ? `RoutingRunStore: no store is configured for shard key "${shardKey}"`
        : `RoutingRunStore: ${subject} resolves to unconfigured shard key "${shardKey}"`
    );
    this.name = "UnknownShardKey";
    this.shardKey = shardKey;
    this.configured = configured;
  }
}

/**
 * The decision whether an id-less operation also asks the store under {@link MEMORYDB_SHARD_KEY}.
 * `bornHere()` answers whether the call creates a generation 3 run, `organizationOpens()` whether
 * the caller's organisation opens it. Both read the caller's context, so the routing passes no
 * argument. `archiveFlagsOn()` answers whether the caller's organisation has the archive's flag and
 * the read path's flag on; it is asked only when an archive is registered, the gate is open and the
 * operation is a read.
 */
export type MemoryDbGate = {
  bornHere(): boolean;
  organizationOpens(): Promise<boolean>;
  archiveFlagsOn(): Promise<boolean>;
};

type Legs = ReadonlyArray<{ key: ShardKey; store: RunStore }>;

export class RoutingRunStore implements RunStore {
  readonly #shards: ReadonlyMap<ShardKey, RunStore>;
  // Sequential probe for a lookup with no routable id. The first non-null result wins, and the LAST
  // entry owns the canonical not-found throw.
  readonly #probeOrder: readonly ShardKey[];
  // Ascending authority for a merge. The last write wins, so the highest-authority shard wins a
  // duplicate id. Every merge in this class MUST use this order.
  readonly #precedence: readonly ShardKey[];
  // One entry per distinct database, in precedence order. A fan-out sum iterates this, never #shards.
  readonly #waitpointKeyAliasShards: ReadonlyArray<{ key: ShardKey; aliasOf?: ShardKey }>;
  readonly #distinctStores: Legs;
  // An id-less operation asks the store under m only when #gatedStores opens the gate.
  readonly #memoryDbGate: MemoryDbGate | undefined;
  readonly #hasMemoryDb: boolean;
  readonly #storesWithoutMemoryDb: Legs;
  // #distinctStores with the archive at its rank; undefined when no archive is registered.
  readonly #storesWithArchive: Legs | undefined;
  // The two id-less defaults. They differ by role on purpose: a route with no id lands on the
  // steady-state home, a waitpoint read with no id lands on the legacy store.
  readonly #idlessRouteShard: ShardKey;
  readonly #idlessWaitpointShard: ShardKey;
  // Id to shard key. `resolveShard` is the gen-2 seam. `classify` is the gen-1 seam, kept because
  // five sites inject it and three of those are the regression corpus. A gen-1 classifier can
  // only ever name the two reserved keys, so it can never reach a gen-2 shard.
  readonly #resolveShardKey: (id: string) => ShardKey;
  readonly #metrics: RoutingStoreMetrics;
  readonly #logger: Logger;

  // Compat constructor: the two gen-1 stores, keyed by their reserved shard keys. The options type
  // MUST stay closed — a union arm loosens the excess-property check and retires the
  // `@ts-expect-error onLegacyRead` lock in the test corpus.
  constructor(options: {
    new: RunStore;
    legacy: RunStore;
    classify?: (id: string) => Residency;
    resolveShard?: (id: string) => ShardKey;
    shards?: ReadonlyArray<{ key: ShardKey; store: RunStore; aliasOf?: ShardKey }>;
    memoryDbGate?: MemoryDbGate;
    archive?: RunStore;
    metrics?: RoutingStoreMetrics;
    logger?: Logger;
  }) {
    const shards = options.shards ?? [];
    // Keys must be unique across the reserved pair and every configured shard. A key of "new" or
    // "legacy" would overwrite the reserved #shards entry; a repeated custom key would appear twice
    // in #precedence and #distinctStores, so a fan-out would query one database twice.
    const shardKeys = [NEW_SHARD, LEGACY_SHARD, ...shards.map((s) => s.key)];
    const uniqueKeys = options.archive ? [...shardKeys, ARCHIVE_SHARD] : shardKeys;
    if (new Set(uniqueKeys).size !== uniqueKeys.length) {
      throw new Error(
        "RoutingRunStore: shard keys must be unique and cannot reuse the reserved 'new' or 'legacy' keys"
      );
    }
    const configured = new Set<ShardKey>(shardKeys);
    const aliasedKeys = new Set(shards.filter((s) => s.aliasOf !== undefined).map((s) => s.key));
    for (const shard of shards) {
      if (shard.aliasOf === undefined) {
        continue;
      }
      // An alias must name a REAL root store, so #distinctStores keeps exactly one entry per
      // database. A target that is itself aliased (a chain or a cycle) would drop every key in the
      // cycle from #distinctStores, and that database would vanish from every read and write.
      if (!configured.has(shard.aliasOf)) {
        throw new Error(
          `RoutingRunStore: shard "${shard.key}" declares aliasOf "${shard.aliasOf}", which is not configured`
        );
      }
      if (shard.aliasOf === shard.key || aliasedKeys.has(shard.aliasOf)) {
        throw new Error(
          `RoutingRunStore: shard "${shard.key}" aliasOf "${shard.aliasOf}" must name a non-aliased store; chains and cycles are not allowed`
        );
      }
    }

    this.#waitpointKeyAliasShards = shards;

    this.#shards = new Map<ShardKey, RunStore>([
      [NEW_SHARD, options.new],
      [LEGACY_SHARD, options.legacy],
      ...shards.map((s) => [s.key, s.store] as const),
      ...(options.archive ? [[ARCHIVE_SHARD, options.archive] as const] : []),
    ]);

    const gen2Keys = shards.map((s) => s.key);
    if (options.archive) {
      // The archive ranks directly below m, so m's row wins a merge.
      const atM = gen2Keys.indexOf(MEMORYDB_SHARD_KEY);
      gen2Keys.splice(atM === -1 ? gen2Keys.length : atM, 0, ARCHIVE_SHARD);
    }
    this.#probeOrder = [NEW_SHARD, LEGACY_SHARD, ...gen2Keys];
    this.#precedence = [LEGACY_SHARD, NEW_SHARD, ...gen2Keys];
    this.#idlessRouteShard = NEW_SHARD;
    this.#idlessWaitpointShard = LEGACY_SHARD;
    const classify = options.classify;
    this.#resolveShardKey =
      options.resolveShard ??
      (classify !== undefined
        ? (id: string) => (classify(id) === "NEW" ? NEW_SHARD : LEGACY_SHARD)
        : coreResolveShard);

    // One entry per physical database, in precedence order. A declared alias contributes none:
    // it shares its target's database, and a second leg over one database double-counts a sum.
    // The discriminator is the DECLARATION, not object identity — the wiring layer may build a
    // second store object over a shared client.
    // Direct map lookup rather than #shardStore: every key here comes from #precedence, so it is
    // configured by construction, and #shardStore counts a ROUTED operation — building the list
    // must not bump the per-shard counter at boot.
    // Assigned before #distinctStores: reintroducing #shardStore below would otherwise throw on
    // an unassigned #metrics at construction, in every deployment, at boot.
    this.#metrics = options.metrics ?? noopRoutingStoreMetrics;

    const legs = this.#precedence
      .filter((key) => !aliasedKeys.has(key))
      .map((key) => ({ key, store: this.#shards.get(key)! }));
    // Only #gatedStores hands out the archive's leg: every call site reads #distinctStores directly
    // when no store is under m.
    this.#storesWithArchive = options.archive ? legs : undefined;
    this.#distinctStores = options.archive ? legs.filter((s) => s.key !== ARCHIVE_SHARD) : legs;
    this.#memoryDbGate = options.memoryDbGate;
    this.#hasMemoryDb = this.#distinctStores.some((s) => s.key === MEMORYDB_SHARD_KEY);
    this.#storesWithoutMemoryDb = this.#distinctStores.filter((s) => s.key !== MEMORYDB_SHARD_KEY);
    this.#logger = options.logger ?? new Logger("RoutingRunStore", "warn");
  }

  // A routing store spans two databases and has no single primary — routed reads resolve the
  // OWNING sub-store's primary internally (#ownPrimary).
  get primaryReadClient(): ReadClient {
    throw new Error(
      "RoutingRunStore has no single primary read client; routed reads use the owning sub-store's primary"
    );
  }

  // Map a caller-passed read client onto a routed store. The caller's client is bound to the
  // control-plane connection — the wrong database for a NEW-resident row — so it is never forwarded
  // verbatim. A WRITER/tx signals read-your-writes (the just-written row must beat replica lag), so
  // the routed read runs on the owning store's OWN primary. A caller-passed REPLICA (branded) or no
  // client keeps the owning store's replica, preserving read scaling.
  static #ownPrimary(store: RunStore, client: ReadClient | undefined): ReadClient | undefined {
    return client != null && !isReadReplicaClient(client) ? store.primaryReadClient : undefined;
  }

  // The store for a shard key. REACHABLE with the compat constructor: it defaults to the real
  // `resolveShard`, which is pure id-shape, so any gen-2 shaped id names a shard char even when
  // no shard is configured. Fails loud rather than reading the wrong database; the API boundary
  // turns `UnknownShardKey` into a 404 so a caller-supplied id cannot induce a 5xx.
  #shardStore(key: ShardKey): RunStore {
    const store = this.#shards.get(key);
    if (store === undefined) {
      throw new UnknownShardKey(key, [...this.#shards.keys()]);
    }
    return store;
  }

  // Counted separately from #shardStore, which probes, fan-outs and fallback legs also go through.
  // Only a key an id resolved to on its own is traffic for that shard.
  #shardStoreRoutedById(key: ShardKey): RunStore {
    const store = this.#shardStore(key);
    this.#metrics.recordShardRouted(key);
    return store;
  }

  // A duplicate id is EXPECTED across the gen-1 pair (drain mirrors a token onto both). Any other
  // combination breaks id-determinism: alarm, but keep the deterministic pick.
  #reportDuplicateId(id: string, shardKeys: ShardKey[]): void {
    if (shardKeys.every((key) => key === NEW_SHARD || key === LEGACY_SHARD)) {
      return;
    }
    this.#metrics.recordDuplicateId(shardKeys);
    this.#logger.error("RoutingRunStore: one id returned by two shards", { id, shardKeys });
  }

  // Merge key-tagged legs, keeping one row per id. Legs MUST arrive in #precedence order, so the
  // highest-authority copy is written last and wins. A winner keeps the POSITION of its first
  // sighting: callers observe row order whenever `orderBy` is absent. Rows whose projection omits
  // `id` cannot be deduped and pass through unchanged. A duplicate whose reporting keys leave the
  // gen-1 pair alarms via #reportDuplicateId.
  #mergeById<R extends Record<string, unknown>>(legs: Array<{ key: ShardKey; rows: R[] }>): R[] {
    const byId = new Map<string, R>();
    const keysById = new Map<string, ShardKey[]>();
    const passthrough: R[] = [];
    for (const { key, rows } of legs) {
      for (const row of rows) {
        const id = row.id;
        if (typeof id !== "string") {
          passthrough.push(row);
          continue;
        }
        byId.set(id, row);
        const keys = keysById.get(id);
        if (keys) keys.push(key);
        else keysById.set(id, [key]);
      }
    }
    for (const [id, keys] of keysById) {
      if (keys.length > 1) this.#reportDuplicateId(id, keys);
    }
    return [...byId.values(), ...passthrough];
  }

  // Where to look for waitpoint ids the run's own shard did not return. A gen-2 id names exactly
  // one shard, so it goes there and nowhere else — that is what keeps the legs disjoint and the sum
  // sound. A cuid names no shard: drain can mirror it onto NEW while it keeps its id, and a gen-2
  // run can block on a pre-gen-2 cuid token, so there is no single gen-1 partner. Both gen-1 stores
  // are probed and the results are de-duped by id. A target equal to `runKey` is skipped (already
  // probed); an id resolving to an unconfigured shard fails loud rather than being dropped.
  #partitionAbsentIds(runKey: ShardKey, ids: string[]): Array<{ key: ShardKey; ids: string[] }> {
    const byKey = new Map<ShardKey, string[]>();
    const push = (key: ShardKey, id: string) => {
      // The run's own shard was already probed, so skip it. But an id resolving to a shard nobody
      // configured is UnknownShardKey: silently dropping it here would UNDER-count a pending
      // waitpoint and prematurely unblock the run — the exact failure this method guards against.
      // Fail loud instead (§7 append-only rule).
      if (key === runKey) return;
      if (!this.#shards.has(key)) {
        throw new UnknownShardKey(key, [...this.#shards.keys()], `waitpoint "${id}"`);
      }
      const bucket = byKey.get(key);
      if (bucket) bucket.push(id);
      else byKey.set(key, [id]);
    };
    for (const id of ids) {
      const home = this.#shardKeyOfSafe(id);
      if (home === LEGACY_SHARD) {
        push(LEGACY_SHARD, id);
        push(NEW_SHARD, id);
      } else {
        push(home, id);
      }
    }
    return this.#precedence
      .filter((key) => byKey.has(key))
      .map((key) => ({ key, ids: byKey.get(key)! }));
  }

  // A cuid is deliberately probed on BOTH gen-1 stores, so the same id from both is the expected
  // drain mirror, not a violation. Any other id maps to one shard, so a two-leg return is a bug.
  #isGen1MirrorProbe(id: string): boolean {
    return this.#shardKeyOfSafe(id) === LEGACY_SHARD;
  }

  // The gen-1 pair members other than `key`. A cuid waitpoint can only ever be drain-relocated
  // BETWEEN the two gen-1 stores, so its "where does it really live" probe stays confined here and
  // never touches a gen-2 shard.
  #gen1PairExcept(key: ShardKey): Array<{ key: ShardKey; store: RunStore }> {
    return [NEW_SHARD, LEGACY_SHARD]
      .filter((k) => k !== key)
      .map((k) => ({ key: k, store: this.#shardStore(k) }));
  }

  // The shard that owns an existing id. Throws only when an injected resolver throws.
  #shardKeyOf(id: string): ShardKey {
    return this.#resolveShardKey(id);
  }

  // An unclassifiable id is treated as LEGACY (probe the control-plane DB rather than drop a
  // real run), matching the read-through layer's policy.
  #shardKeyOfSafe(id: string): ShardKey {
    try {
      return this.#shardKeyOf(id);
    } catch {
      return LEGACY_SHARD;
    }
  }

  // Whether the operation names a generation 3 id: a top-level `id`, `friendlyId` or `…Id` field of
  // `where` (as a string, `{ equals }` or `{ in }`), or one of `ids`. Nothing nested is read.
  #namesMemoryDbId(where: unknown, ids: ReadonlyArray<unknown> = []): boolean {
    const candidates: unknown[] = [...ids];
    if (where && typeof where === "object") {
      for (const [key, value] of Object.entries(where)) {
        if (key !== "id" && key !== "friendlyId" && !key.endsWith("Id")) continue;
        candidates.push(value);
        if (value && typeof value === "object") {
          const { equals, in: list } = value as { equals?: unknown; in?: unknown };
          candidates.push(equals, ...(Array.isArray(list) ? list : []));
        }
      }
    }
    return candidates.some(
      (id) => typeof id === "string" && this.#shardKeyOfSafe(id) === MEMORYDB_SHARD_KEY
    );
  }

  // The legs of one id-less operation when a store is under m. The gate opens on a generation 3 id
  // in the predicate, then `bornHere()`, then `organizationOpens()`, each asked only if the one
  // before did not open it. A rejection of `organizationOpens()` fails the operation. An open read
  // also asks the registered archive when `archiveFlagsOn()` resolves true; its rejection fails it too.
  async #gatedStores(
    where: unknown,
    ids?: ReadonlyArray<unknown>,
    operation: "read" | "write" = "read"
  ): Promise<Legs> {
    const open =
      this.#namesMemoryDbId(where, ids) ||
      this.#memoryDbGate?.bornHere() === true ||
      (await this.#memoryDbGate?.organizationOpens()) === true;
    if (!open) return this.#storesWithoutMemoryDb;
    if (this.#storesWithArchive === undefined || operation === "write") return this.#distinctStores;
    return (await this.#memoryDbGate?.archiveFlagsOn()) === true
      ? this.#storesWithArchive
      : this.#distinctStores;
  }

  // `stores` sorted by `order`. Shared by #probeFirst and #fanOut so every ordered walk over a
  // leg list goes through one sort.
  #orderedLegs(stores: Legs, order: readonly ShardKey[]): Legs {
    const rank = new Map(order.map((key, i) => [key, i]));
    return [...stores].sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0));
  }

  // A lookup with no routable id. At two distinct stores this is the sequential short circuit,
  // byte-identical to before: the second leg is never queried when the first answers. Above two,
  // a sequential walk would cost N round trips, so every leg is issued in parallel and the winner
  // comes from #precedence. `isLast` marks the leg that owns the canonical not-found throw.
  // `throwOnMiss` is for a caller whose `isLast` arm throws: a full parallel miss then asks the
  // LEGACY leg again with that arm. Any other caller gets the LEGACY leg's own answer.
  async #probeFirst<R>(
    stores: Legs,
    fn: (store: RunStore, key: ShardKey, isLast: boolean) => Promise<R>,
    opts?: { alarmOnDuplicate?: boolean; throwOnMiss?: boolean; parallel?: boolean }
  ): Promise<R> {
    const legs = this.#orderedLegs(stores, this.#probeOrder);
    const lastIndex = legs.length - 1;

    // `parallel` keeps the N-store semantics (rejections held, highest precedence wins) for a
    // caller that already removed a leg from an N-store probe.
    if (legs.length <= 2 && !opts?.parallel) {
      for (let i = 0; i < lastIndex; i++) {
        const { store, key } = legs[i]!;
        const found = await fn(store, key, false);
        if (found != null) {
          return found;
        }
      }
      const { store, key } = legs[lastIndex]!;
      return fn(store, key, true);
    }

    // Parallel. Every leg takes the NON-throwing arm, so one leg cannot reject a lookup another
    // leg answers. A rejection is held and only surfaces when nothing was found.
    const settled = await Promise.allSettled(legs.map(({ store, key }) => fn(store, key, false)));

    const hits: Array<{ key: ShardKey; value: Awaited<R> }> = [];
    let firstRejection: unknown;
    settled.forEach((outcome, i) => {
      if (outcome.status === "rejected") {
        firstRejection ??= outcome.reason;
        return;
      }
      if (outcome.value != null) {
        hits.push({ key: legs[i]!.key, value: outcome.value });
      }
    });

    // A row on two stores is a routing-invariant violation for entities that live on exactly one
    // store (runs, waitpoints, attempts, snapshots). Batches are the exception: `batchTriggerV3`
    // writes raw to the control plane while runEngine routes by id, so a batch is legitimately
    // dual-resident. Those callers pass `alarmOnDuplicate: false` so a batch on legacy + a gen-2
    // shard is not mistaken for a violation. A lookup with no id in its where returns a different
    // row from each store, so only an id seen on two stores counts; a hit with no id can't be
    // compared.
    if (hits.length > 1 && opts?.alarmOnDuplicate !== false) {
      const keysById = new Map<string, ShardKey[]>();
      for (const { key, value } of hits) {
        const id = (value as { id?: unknown }).id;
        if (typeof id !== "string") continue;
        const keys = keysById.get(id);
        if (keys) keys.push(key);
        else keysById.set(id, [key]);
      }
      for (const [id, keys] of keysById) {
        if (keys.length > 1) this.#reportDuplicateId(id, keys);
      }
    }
    if (hits.length > 0) {
      // Highest authority wins: #precedence ascends, so take the last hit in that order.
      const rank = new Map(this.#precedence.map((key, i) => [key, i]));
      hits.sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0));
      return hits[hits.length - 1]!.value;
    }
    if (firstRejection !== undefined) {
      throw firstRejection;
    }
    // Nothing found anywhere. The LEGACY leg owns the canonical not-found throw, so give it the
    // throwing arm. One extra query, on the miss path only, and only for a caller that throws.
    // Every other caller already has the LEGACY leg's answer: asking again would repeat the query.
    const legacyIndex = legs.findIndex(({ key }) => key === LEGACY_SHARD);
    if (!opts?.throwOnMiss && legacyIndex !== -1) {
      return (settled[legacyIndex] as PromiseFulfilledResult<Awaited<R>>).value;
    }
    const legacy = this.#shardStore(LEGACY_SHARD);
    return fn(legacy, LEGACY_SHARD, true);
  }

  // Run `fn` on every DISTINCT store in parallel. `order` selects the ordering; membership is
  // always one entry per database, so an aliased key never contributes a second leg.
  #fanOut<R>(
    stores: Legs,
    order: readonly ShardKey[],
    fn: (store: RunStore, key: ShardKey) => Promise<R>
  ): Promise<R[]> {
    const legs = this.#orderedLegs(stores, order);
    return Promise.all(legs.map(({ store, key }) => fn(store, key)));
  }

  // Apply `fn` to every shard and sum the counts. A sum is order-independent, so this takes no order.
  async #sumCounts(
    stores: Legs,
    fn: (store: RunStore, key: ShardKey) => Promise<{ count: number }>
  ): Promise<Prisma.BatchPayload> {
    const legs = await this.#fanOut(stores, this.#probeOrder, fn);
    return { count: legs.reduce((sum, leg) => sum + leg.count, 0) };
  }

  // Group ids by owning shard, then run `fn` once per NON-EMPTY bucket, in `order`, in parallel. A
  // shard with no id is never queried, so no leg issues an empty `IN ()`.
  async #fanOutPartitioned<R>(
    order: readonly ShardKey[],
    ids: string[],
    fn: (store: RunStore, shardIds: string[], key: ShardKey) => Promise<R>
  ): Promise<R[]> {
    const byShard = new Map<ShardKey, string[]>();
    for (const id of ids) {
      const key = this.#shardKeyOfSafe(id);
      // An id resolving to a shard nobody configured is UnknownShardKey. Dropping it would silently
      // omit a row from the hydrated set, so fail loud (§7 append-only rule).
      if (!this.#shards.has(key)) {
        throw new UnknownShardKey(key, [...this.#shards.keys()], `id "${id}"`);
      }
      const bucket = byShard.get(key);
      if (bucket) bucket.push(id);
      else byShard.set(key, [id]);
    }
    const legs: Array<Promise<R>> = [];
    for (const key of order) {
      const shardIds = byShard.get(key);
      if (shardIds !== undefined) {
        legs.push(fn(this.#shardStore(key), shardIds, key));
      }
    }
    return Promise.all(legs);
  }

  // Every distinct store other than `key`'s, in precedence order. With the compat constructor this
  // yields exactly one entry, which is why each caller may take the first. At more than two shards
  // a caller MUST fan out over all of them instead.
  #shardsExcept(stores: Legs, key: ShardKey): Array<{ key: ShardKey; store: RunStore }> {
    return stores.filter((s) => s.key !== key);
  }

  // A `findRuns` caller bound to the given store (preserves `this`; the overload set isn't
  // assignable to a single call signature, so it's cast through the implementation shape). A
  // caller-passed client resolves to the store's own primary (#ownPrimary) on every call.
  #findManyOn(
    store: RunStore,
    client: ReadClient | undefined
  ): (args: unknown) => Promise<Array<Record<string, unknown>>> {
    const fn = store.findRuns as (
      args: unknown,
      client?: ReadClient
    ) => Promise<Array<Record<string, unknown>>>;
    const resolved = RoutingRunStore.#ownPrimary(store, client);
    return (args: unknown) => fn.call(store, args, resolved);
  }

  // Route an existing run-ops id by residency. Throws on an unclassifiable id.
  #route(id: string): RunStore {
    return this.#shardStoreRoutedById(this.#shardKeyOf(id));
  }

  // Best-effort shard key; falls back to #idlessRouteShard when the id is absent. Classification is
  // total (any id without the v1 version marker is LEGACY), so the catch below only guards injected
  // classifiers that still throw.
  #routeKeyOrDefault(id: string | undefined): ShardKey {
    if (typeof id !== "string") {
      return this.#idlessRouteShard;
    }
    try {
      return this.#shardKeyOf(id);
    } catch {
      return this.#idlessRouteShard;
    }
  }

  #routeOrNew(id: string | undefined): RunStore {
    const key = this.#routeKeyOrDefault(id);
    // An absent id fell back to the default store rather than resolving anywhere, so it is not
    // traffic attributable to that shard.
    return typeof id === "string" ? this.#shardStoreRoutedById(key) : this.#shardStore(key);
  }

  // WRITE routing is pure id-shape (cuid → LEGACY, run-ops id → NEW). A LEGACY-classified id is
  // always LEGACY-resident; no marker check exists. Kept async so the many
  // `await this.#routeForWrite(...)` call sites need no edits (awaiting a resolved store is
  // a no-op).
  async #routeForWrite(id: string): Promise<RunStore> {
    return this.#route(id);
  }

  async #routeOrNewForWrite(id: string | undefined): Promise<RunStore> {
    return this.#routeOrNew(id);
  }

  // Resolve the store that OWNS the run and open ONE transaction on ITS own client. The
  // co-resident multi-write unit (e.g. startAttempt + createExecutionSnapshot) runs against the
  // tx-bound store the owner yields, so both writes share one transaction on the run's DB and a
  // failure between them rolls BOTH back. This is NOT a cross-DB transaction — the unit is co-resident
  // by construction (all writes target the one run on the one owning DB). Unclassifiable / absent id
  // falls back to NEW (the steady-state home), mirroring #routeOrNewForWrite.
  getWaitpointKeyScope(ownerId?: string): string {
    const key = this.#routeKeyOrDefault(ownerId);
    this.#shardStore(key); // Reject an unconfigured owner before any key publication.
    const canonical =
      this.#waitpointKeyAliasShards.find((shard) => shard.key === key)?.aliasOf ?? key;
    return canonical === NEW_SHARD || canonical === LEGACY_SHARD ? canonical : `shard:${canonical}`;
  }

  getWaitpointKeyScopes(): string[] {
    // The archive ranks in #probeOrder for run reads only; no waitpoint key is ever published under it.
    const scopes = this.#probeOrder
      .filter((key) => key !== ARCHIVE_SHARD)
      .map((key) => {
        const canonical =
          this.#waitpointKeyAliasShards.find((shard) => shard.key === key)?.aliasOf ?? key;
        return canonical === NEW_SHARD || canonical === LEGACY_SHARD
          ? canonical
          : `shard:${canonical}`;
      });
    return [...new Set(scopes)];
  }

  runInWaitpointKeyTransaction<R>(
    ownerId: string | undefined,
    organizationId: string,
    acceptUntil: number,
    fn: (store: RunStore, tx: PrismaClientOrTransaction) => Promise<R>
  ): Promise<R> {
    return this.#routeOrNew(ownerId).runInWaitpointKeyTransaction(
      ownerId,
      organizationId,
      acceptUntil,
      fn
    );
  }

  runInTransaction<R>(
    runId: string | undefined,
    fn: (store: RunStore, tx: PrismaClientOrTransaction) => Promise<R>
  ): Promise<R> {
    return this.#routeOrNew(runId).runInTransaction(runId, fn);
  }

  // Resolve which store ACTUALLY holds a waitpoint id: drain-on-read can relocate a cuid
  // waitpoint onto NEW while keeping its id, so probe the id-shape's home then the other.
  // `onPrimary` probes each store's own primary (read-your-writes callers; a fresh row may not
  // be on the replica yet, which would mis-resolve the store).
  async #resolveWaitpointStore(id: string | undefined, onPrimary = false): Promise<RunStore> {
    const homeKey = typeof id === "string" ? this.#shardKeyOfSafe(id) : this.#idlessWaitpointShard;
    const home = this.#shardStore(homeKey);
    if (typeof id !== "string") {
      return home;
    }
    // A gen-2 waitpoint carries its shard in its id and its row lives there. No probe.
    if (homeKey !== NEW_SHARD && homeKey !== LEGACY_SHARD) {
      return home;
    }
    if (
      await home.findWaitpoint({ where: { id } }, onPrimary ? home.primaryReadClient : undefined)
    ) {
      return home;
    }
    for (const { key, store } of this.#gen1PairExcept(homeKey)) {
      if (
        await store.findWaitpoint(
          { where: { id } },
          onPrimary ? store.primaryReadClient : undefined
        )
      ) {
        this.#metrics.recordWaitpointProbeFallback(homeKey, key);
        return store;
      }
    }
    return home;
  }

  static #waitpointId(clause: unknown): string | undefined {
    const id = clause && typeof clause === "object" ? (clause as { id?: unknown }).id : undefined;
    return typeof id === "string" ? id : undefined;
  }

  // ---------------------------------------------------------------------------
  // TaskRun-core: Create — a run is born on the store named by its MINTED id-kind:
  // cuid → LEGACY, run-ops id → NEW, unclassifiable → NEW. The mint layer encodes
  // inherited residency into the id-kind, so create-by-id-shape is correct;
  // a brand-new run has no redirect marker.
  //
  // The caller's `tx` is intentionally NOT forwarded: it is the control-plane
  // client, but a residency-routed create must run on the OWNING store's own
  // client or the row lands in the wrong DB. Safe to drop — a create is a single
  // nested `taskRun.create` that joins no cross-DB transaction.
  // ---------------------------------------------------------------------------

  createRun(
    params: CreateRunInput,
    _tx?: PrismaClientOrTransaction
  ): Promise<TaskRunWithWaitpoint> {
    return this.#routeOrNew(params.data.id).createRun(params);
  }

  createCancelledRun(
    params: CreateCancelledRunInput,
    _tx?: PrismaClientOrTransaction
  ): Promise<TaskRun> {
    return this.#routeOrNew(params.data.id).createCancelledRun(params);
  }

  createFailedRun(
    params: CreateFailedRunInput,
    _tx?: PrismaClientOrTransaction
  ): Promise<TaskRunWithWaitpoint> {
    return this.#routeOrNew(params.data.id).createFailedRun(params);
  }

  // ---------------------------------------------------------------------------
  // TaskRun-core: Read — route existing-id lookups by residency
  // ---------------------------------------------------------------------------

  findRun<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }> | null>;
  findRun<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }> | null>;
  findRun(where: Prisma.TaskRunWhereInput, client?: ReadClient): Promise<TaskRun | null>;
  findRun(
    where: Prisma.TaskRunWhereInput,
    argsOrClient?: { select?: unknown; include?: unknown } | ReadClient,
    _client?: ReadClient
  ): Promise<unknown> {
    // Pass through only the select/include args; the caller's actual client object is never
    // forwarded to the routed store (the control-plane writer can't query the NEW DB). But its
    // PRESENCE is the read-your-writes signal: a client means the caller just wrote this run and
    // needs to beat replica lag, so route to the OWNING store's own primary (writer). Nothing
    // keeps the default — the owning store's replica.
    const args = selectOrIncludeArgs(argsOrClient);
    const onPrimary = readYourWrites(argsOrClient, _client);
    const id = idFromWhere(where);
    if (id !== undefined) {
      // Residency-classifiable (id/friendlyId): id-shape is destiny for a run's whole life — a run-ops
      // id lives on NEW, a cuid on LEGACY — so read the one owning store (no cross-store fan-out).
      const store = this.#routeOrNew(id);
      const method = onPrimary ? "findRunOnPrimary" : "findRun";
      return (store[method] as (...rest: unknown[]) => Promise<unknown>)(where, args);
    }
    // Unclassifiable where (e.g. spanId, idempotencyKey): the run may live on either DB,
    // so fan out NEW-first then LEGACY rather than defaulting to NEW — defaulting silently
    // misses legacy-resident runs (span detail, idempotency-dedup probe, etc.).
    return this.#findRunUnrouted(where, args, onPrimary);
  }

  async #findRunUnrouted(
    where: Prisma.TaskRunWhereInput,
    args: unknown,
    onPrimary: boolean
  ): Promise<unknown> {
    const method = onPrimary ? "findRunOnPrimary" : "findRun";
    const stores = this.#hasMemoryDb ? await this.#gatedStores(where) : this.#distinctStores;
    return this.#probeFirst(stores, (store) =>
      (store[method] as (...rest: unknown[]) => Promise<unknown>)(where, args)
    );
  }

  findRuns<S extends Prisma.TaskRunSelect>(
    args: {
      where: Prisma.TaskRunWhereInput;
      select: S;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>[]>;
  findRuns<I extends Prisma.TaskRunInclude>(
    args: {
      where: Prisma.TaskRunWhereInput;
      include: I;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }>[]>;
  findRuns(
    args: {
      where: Prisma.TaskRunWhereInput;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<TaskRun[]>;
  findRuns(
    args: {
      where: Prisma.TaskRunWhereInput;
      select?: unknown;
      include?: unknown;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<unknown> {
    // SPLIT-mode routing across NEW + LEGACY. A bounded id set is routed per id to its owning
    // store by residency (#findRunsByIdSet); an open predicate with no id to route on unions both
    // stores and dedupes NEW-wins (#findRunsOpen). Either way orderBy/take/skip are re-imposed
    // globally over the merged rows. The caller's client is never forwarded verbatim (it is the
    // control-plane client); its presence routes each leg to that store's OWN primary
    // (read-your-writes), else each store reads its own replica as before.
    return this.#findRunsRouted(args, client);
  }

  async #findRunsRouted(args: FindRunsArgs, client?: ReadClient): Promise<unknown[]> {
    if (args.cursor) {
      // No caller paginates findRuns by Prisma cursor in split mode (the runs list
      // paginates in ClickHouse and hydrates a bounded id set). Merging cursor windows
      // across two DBs is unsound, so fail loud rather than silently mis-page.
      throw new Error(
        "RoutingRunStore.findRuns: cursor pagination is unsupported in split mode; pass a bounded id set or take/skip"
      );
    }

    const idList = idListFromWhere(args.where);
    if (idList) return this.#findRunsByIdSet(args, idList, client);
    // A friendly id set that names only generation 3 runs: those live only under m (and, once
    // removed from it, in the archive), so the set is routed by id there and no other store is asked.
    const memoryDbIds = this.#hasMemoryDb
      ? this.#memoryDbIdsOfFriendlyIdSet(args.where)
      : undefined;
    return memoryDbIds
      ? this.#findMemoryDbRunsByIdSet(args, memoryDbIds, client)
      : this.#findRunsOpen(args, client);
  }

  // The ids of a friendly id set of generation 3 runs. A predicate with its own `id` constraint
  // (a bound such as `{ gt }`) is not narrowed: narrowing would replace that constraint.
  #memoryDbIdsOfFriendlyIdSet(where: Prisma.TaskRunWhereInput): string[] | undefined {
    if (where.id !== undefined) return undefined;
    const friendlyIds = friendlyIdListFromWhere(where);
    if (!friendlyIds?.length) return undefined;
    if (!friendlyIds.every((id) => this.#shardKeyOfSafe(id) === MEMORYDB_SHARD_KEY))
      return undefined;
    return friendlyIds.map((id) => id.slice(id.indexOf("_") + 1));
  }

  // Bounded id-set (the list hydrate + engine sweeps). Residency is a total function of the id
  // (classifyResidency), so route each id to its owning store and query each store only for its
  // own ids, in parallel; never query NEW for a cuid or LEGACY for a run-ops id. The partitions
  // are disjoint by construction, so the merge needs no dedupe. take/skip are never pushed per
  // store (that would truncate a store's page before the merge knows membership); finalizeRows
  // re-imposes orderBy/take/skip once, globally, over the merged rows.
  async #findRunsByIdSet(
    args: FindRunsArgs,
    ids: string[],
    client?: ReadClient
  ): Promise<unknown[]> {
    const { args: selArgs, addedFields } = ensureProjected(args);
    const fan = { ...selArgs, take: undefined, skip: undefined };
    const legs = await this.#fanOutPartitioned(this.#probeOrder, ids, (store, shardIds) =>
      this.#findManyOn(store, client)(narrowToIds(fan, shardIds))
    );
    return finalizeRows(legs.flat(), args, addedFields);
  }

  // The store under m by id, and the registered archive too when its read flags are on, as the
  // open read asks it; m's row wins a merge.
  async #findMemoryDbRunsByIdSet(
    args: FindRunsArgs,
    ids: string[],
    client?: ReadClient
  ): Promise<unknown[]> {
    const withArchive =
      this.#storesWithArchive !== undefined &&
      (await this.#memoryDbGate?.archiveFlagsOn()) === true;
    if (!withArchive) return this.#findRunsByIdSet(args, ids, client);
    const { args: selArgs, addedFields } = ensureProjected(args);
    const fan = narrowToIds({ ...selArgs, take: undefined, skip: undefined }, ids);
    const stores = this.#storesWithArchive!.filter(
      (s) => s.key === MEMORYDB_SHARD_KEY || s.key === ARCHIVE_SHARD
    );
    const legs = await this.#fanOut(stores, this.#precedence, async (store, key) => ({
      key,
      rows: (await this.#findManyOn(store, client)(fan)) as Record<string, unknown>[],
    }));
    return finalizeRows(this.#mergeById(legs), args, addedFields);
  }

  // Open predicate (e.g. `{ batchId }`, `{ status, runtimeEnvironmentId }`): no id set to
  // partition, so query both stores and dedupe by id (NEW wins).
  async #findRunsOpen(args: FindRunsArgs, client?: ReadClient): Promise<unknown[]> {
    const { args: selArgs, addedFields } = ensureProjected(args);
    const fan = widenForMerge(selArgs);
    const stores = this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#precedence, async (store, key) => ({
      key,
      rows: (await this.#findManyOn(store, client)(fan)) as Record<string, unknown>[],
    }));
    return finalizeRows(this.#mergeById(legs), args, addedFields);
  }

  // Canonical grouped replacement for `Promise.all(ids.map(id => readThroughRun(id)))`: reuses
  // `findRuns`'s bounded id-set path (`#findRunsByIdSet`), so NEW is queried once for the whole set
  // and LEGACY once more only for the misses — never one round trip per id. Returns an id-keyed Map;
  // missing/duplicate ids are simply absent/collapsed.
  findRunsByIds<S extends Prisma.TaskRunSelect>(
    ids: string[],
    args: { select: S },
    client?: ReadClient
  ): Promise<Map<string, Prisma.TaskRunGetPayload<{ select: S }>>>;
  findRunsByIds<I extends Prisma.TaskRunInclude>(
    ids: string[],
    args: { include: I },
    client?: ReadClient
  ): Promise<Map<string, Prisma.TaskRunGetPayload<{ include: I }>>>;
  findRunsByIds(ids: string[], client?: ReadClient): Promise<Map<string, TaskRun>>;
  async findRunsByIds(
    ids: string[],
    argsOrClient?:
      | { select?: Record<string, unknown>; include?: Record<string, unknown> }
      | ReadClient,
    _client?: ReadClient
  ): Promise<Map<string, unknown>> {
    if (ids.length === 0) {
      return new Map();
    }
    const args = selectOrIncludeArgs(argsOrClient);
    // Mirrors `readYourWrites`'s slot recovery: when `argsOrClient` isn't a `{select|include}`
    // object it may itself BE the client (2-arg call) or be undefined with the client in the
    // 3rd slot (an explicit `(ids, undefined, client)` call, e.g. from a relation hydrator).
    const client =
      args === undefined ? ((argsOrClient as ReadClient | undefined) ?? _client) : _client;
    // Force `id` into the projection so the map can key off it, even when the caller's select
    // omits it — `findRuns` would otherwise strip it back out as an added-for-merge-only field.
    const projected = args?.select
      ? { select: { ...args.select, id: true } }
      : args?.include
        ? { include: args.include }
        : {};
    const rows = (await this.findRuns(
      { where: { id: { in: boundedIn(ids) } }, ...projected } as FindRunsArgs,
      client
    )) as Record<string, unknown>[];
    const byId = new Map<string, unknown>();
    // Strip the id we force-injected for map keying when the caller's select did not ask for it,
    // so returned values match the declared payload type and never leak an unrequested id.
    const stripInjectedId = args?.select != null && !("id" in (args.select as object));
    for (const row of rows) {
      const key = row.id as string;
      if (stripInjectedId) {
        delete row.id;
      }
      byId.set(key, row);
    }
    return byId;
  }

  async findRunsByIdempotencyKeys(
    args: { runtimeEnvironmentId: string; taskIdentifier: string; idempotencyKeys: string[] },
    client?: ReadClient
  ): Promise<IdempotencyKeyRunMatch[]> {
    if (args.idempotencyKeys.length === 0) {
      return [];
    }
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#precedence, (store, key) =>
      store
        .findRunsByIdempotencyKeys(args, RoutingRunStore.#ownPrimary(store, client))
        .then((rows) => ({ key, rows }))
    );
    // Dedupe by KEY, not id: two runs on two shards can legitimately share a global key. Across the
    // gen-1 pair the winner stays today's precedence result (NEW wins), which the duplicate-guard
    // contract depends on. Once a gen-2 shard supplies a candidate, order by creation instead, so
    // the winner does not depend on configured shard order.
    const byKey = new Map<string, Array<{ key: ShardKey; row: IdempotencyKeyRunMatch }>>();
    for (const { key, rows } of legs) {
      for (const row of rows) {
        if (row.idempotencyKey == null) continue;
        const bucket = byKey.get(row.idempotencyKey);
        if (bucket) bucket.push({ key, row });
        else byKey.set(row.idempotencyKey, [{ key, row }]);
      }
    }
    const out: IdempotencyKeyRunMatch[] = [];
    for (const candidates of byKey.values()) {
      const gen1Only = candidates.every(({ key }) => key === NEW_SHARD || key === LEGACY_SHARD);
      if (gen1Only) {
        out.push(candidates[candidates.length - 1]!.row);
        continue;
      }
      out.push(
        [...candidates].sort((a, b) => {
          const byCreated = a.row.createdAt.getTime() - b.row.createdAt.getTime();
          return byCreated !== 0
            ? byCreated
            : a.row.id < b.row.id
              ? -1
              : a.row.id > b.row.id
                ? 1
                : 0;
        })[0]!.row
      );
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // TaskRun-core: update-family — route by run id in params
  // ---------------------------------------------------------------------------

  async updateMetadata(
    runId: string,
    data: {
      metadata: string | null;
      metadataType?: string;
      metadataVersion: { increment: number };
      updatedAt: Date;
    },
    options: { expectedMetadataVersion?: number },
    tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    return (await this.#routeOrNewForWrite(runId)).updateMetadata(runId, data, options);
  }

  async clearIdempotencyKey(
    params: ClearIdempotencyKeyInput,
    tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    // `byId` has a single classifiable run id — route on it. The caller's `tx` is never
    // forwarded (a routed write runs on the owning store's own client).
    if ("byId" in params && params.byId) {
      const store = this.#route(params.byId.runId);
      return store.clearIdempotencyKey(params, undefined);
    }
    // A `byPredicate` whose env mints run-ops ids has NEW-born runs, so check NEW first. But a key
    // minted BEFORE the org flipped still lives on a LEGACY-resident run (idempotency TTL up to 30d),
    // so fall back to LEGACY when NEW matched nothing — otherwise the reset 404s and the stale legacy
    // key keeps deduping. In the steady (fully-drained) state NEW matches and legacy is never touched.
    if ("byPredicate" in params && params.byPredicate?.residency === "NEW") {
      const fromNew = await this.#shardStore(NEW_SHARD).clearIdempotencyKey(params, undefined);
      if (fromNew.count > 0) {
        return fromNew;
      }
      const stores = this.#hasMemoryDb
        ? await this.#gatedStores(undefined, undefined, "write")
        : this.#distinctStores;
      const rest = await Promise.all(
        this.#shardsExcept(stores, NEW_SHARD).map(({ store }) => store.clearIdempotencyKey(params))
      );
      return { count: rest.reduce((sum, leg) => sum + leg.count, fromNew.count) };
    }
    const stores = this.#hasMemoryDb
      ? await this.#gatedStores(
          undefined,
          "byFriendlyIds" in params ? params.byFriendlyIds : undefined,
          "write"
        )
      : this.#distinctStores;
    return this.#sumCounts(stores, (store) => store.clearIdempotencyKey(params));
  }

  // ---------------------------------------------------------------------------
  // Mechanical residency-routing delegates so `implements RunStore` is satisfied and the
  // router is usable end-to-end. Do NOT add per-method create/fan-out nuance here.
  // ---------------------------------------------------------------------------

  async startAttempt<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: {
      attemptNumber: number;
      executedAt?: Date;
      isWarmStart: boolean;
      annotations?: Prisma.InputJsonValue;
    },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).startAttempt(runId, data, args);
  }

  async completeAttemptSuccess<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: {
      completedAt: Date;
      output?: string;
      outputType: string;
      usageDurationMs: number;
      costInCents: number;
      snapshot: CompletionSnapshotInput;
    },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).completeAttemptSuccess(runId, data, args);
  }

  async recordRetryOutcome<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: { machinePreset?: string; usageDurationMs: number; costInCents: number },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).recordRetryOutcome(runId, data, args);
  }

  async requeueRun<S extends Prisma.TaskRunSelect>(
    runId: string,
    args: { select: S; workerQueue?: string },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).requeueRun(runId, args);
  }

  async markRunWaitpointsOnStore(runId: string): Promise<void> {
    return (await this.#routeForWrite(runId)).markRunWaitpointsOnStore(runId);
  }

  async recordBulkActionMembership(
    runId: string,
    bulkActionId: string,
    tx?: PrismaClientOrTransaction
  ): Promise<void> {
    return (await this.#routeForWrite(runId)).recordBulkActionMembership(runId, bulkActionId);
  }

  async cancelRun<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: {
      completedAt?: Date;
      error: TaskRunError;
      bulkActionId?: string;
      usageDurationMs?: number;
      costInCents?: number;
    },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).cancelRun(runId, data, args);
  }

  async failRunPermanently<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: {
      status: TaskRunStatus;
      completedAt: Date;
      error: TaskRunError;
      usageDurationMs: number;
      costInCents: number;
    },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).failRunPermanently(runId, data, args);
  }

  async expireRun<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: {
      error: TaskRunError;
      completedAt: Date;
      expiredAt: Date;
      snapshot: ExpireSnapshotInput;
    },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).expireRun(runId, data, args);
  }

  async expireRunsBatch(
    runIds: string[],
    data: { error: TaskRunError; now: Date },
    tx?: PrismaClientOrTransaction
  ): Promise<number> {
    // Partition by id-shape, call each store only for its own ids, and sum the counts.
    const legs = await this.#fanOutPartitioned(this.#probeOrder, runIds, (store, shardIds) =>
      store.expireRunsBatch(shardIds, data)
    );
    return legs.reduce((sum, leg) => sum + leg, 0);
  }

  async lockRunToWorker(
    runId: string,
    data: LockRunData,
    tx?: PrismaClientOrTransaction
  ): Promise<LockedRun> {
    return (await this.#routeForWrite(runId)).lockRunToWorker(runId, data);
  }

  async parkPendingVersion<S extends Prisma.TaskRunSelect>(
    runId: string,
    data: { statusReason: string },
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).parkPendingVersion(runId, data, args);
  }

  async promotePendingVersionRuns(
    runId: string,
    args?: PromotePendingVersionArgs,
    tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    return (await this.#routeForWrite(runId)).promotePendingVersionRuns(runId, args);
  }

  async expireParkedRun(
    runId: string,
    data: {
      error: TaskRunError;
      completedAt: Date;
      expiredAt: Date;
      statusReason: string;
      snapshot: ExpireSnapshotInput;
    },
    tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    return (await this.#routeForWrite(runId)).expireParkedRun(runId, data);
  }

  async suspendForCheckpoint<I extends Prisma.TaskRunInclude>(
    runId: string,
    args: { include: I },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }>> {
    return (await this.#routeForWrite(runId)).suspendForCheckpoint(runId, args);
  }

  async resumeFromCheckpoint<S extends Prisma.TaskRunSelect>(
    runId: string,
    args: { select: S },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>> {
    return (await this.#routeForWrite(runId)).resumeFromCheckpoint(runId, args);
  }

  async rescheduleRun(
    runId: string,
    data: { delayUntil: Date; queueTimestamp?: Date; snapshot?: RescheduleSnapshotInput },
    tx?: PrismaClientOrTransaction
  ): Promise<TaskRun> {
    return (await this.#routeForWrite(runId)).rescheduleRun(runId, data);
  }

  async enqueueDelayedRun(
    runId: string,
    data: { queuedAt: Date },
    tx?: PrismaClientOrTransaction
  ): Promise<TaskRun> {
    return (await this.#routeForWrite(runId)).enqueueDelayedRun(runId, data);
  }

  async rewriteDebouncedRun(
    runId: string,
    data: RewriteDebouncedRunData,
    tx?: PrismaClientOrTransaction
  ): Promise<TaskRunWithWaitpoint> {
    return (await this.#routeForWrite(runId)).rewriteDebouncedRun(runId, data);
  }

  async pushTags(
    runId: string,
    tags: string[],
    where: { runtimeEnvironmentId: string },
    tx?: PrismaClientOrTransaction
  ): Promise<{ updatedAt: Date }> {
    return (await this.#routeForWrite(runId)).pushTags(runId, tags, where);
  }

  async pushRealtimeStream(
    runId: string,
    streamId: string,
    tx?: PrismaClientOrTransaction
  ): Promise<void> {
    return (await this.#routeForWrite(runId)).pushRealtimeStream(runId, streamId);
  }

  findRunOrThrow<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>>;
  findRunOrThrow<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }>>;
  findRunOrThrow(where: Prisma.TaskRunWhereInput, client?: ReadClient): Promise<TaskRun>;
  findRunOrThrow(
    where: Prisma.TaskRunWhereInput,
    argsOrClient?: { select?: unknown; include?: unknown } | ReadClient,
    _client?: ReadClient
  ): Promise<unknown> {
    // The caller's client is not forwarded, but its presence signals read-your-writes → the
    // owning store's primary (writer); nothing → its replica (see findRun).
    const args = selectOrIncludeArgs(argsOrClient);
    const onPrimary = readYourWrites(argsOrClient, _client);
    const id = idFromWhere(where);
    if (id !== undefined) {
      // Residency-classifiable (id/friendlyId): route to the owning store and let it throw on miss.
      const store = this.#routeOrNew(id);
      // The client goes second when there is no field list: the Postgres store reads it from there.
      return (store.findRunOrThrow as (...rest: unknown[]) => Promise<unknown>)(
        where,
        ...(args === undefined ? [] : [args]),
        onPrimary ? store.primaryReadClient : undefined
      );
    }
    // Unclassifiable where (e.g. spanId): the run may live on either DB, so fan out NEW-first then
    // LEGACY rather than defaulting to NEW — defaulting silently misses legacy-resident runs and
    // throws a spurious not-found (must mirror findRun's #findRunUnrouted fan-out).
    return this.#findRunOrThrowUnrouted(where, args, onPrimary);
  }

  async #findRunOrThrowUnrouted(
    where: Prisma.TaskRunWhereInput,
    args: unknown,
    onPrimary: boolean
  ): Promise<unknown> {
    const probe = onPrimary ? "findRunOnPrimary" : "findRun";
    const stores = this.#hasMemoryDb ? await this.#gatedStores(where) : this.#distinctStores;
    // The last probe leg owns the canonical not-found throw when every shard misses.
    return this.#probeFirst(
      stores,
      (store, _key, isLast) =>
        isLast
          ? // The client goes second when there is no field list: the Postgres store reads it from there.
            (store.findRunOrThrow as (...rest: unknown[]) => Promise<unknown>)(
              where,
              ...(args === undefined ? [] : [args]),
              onPrimary ? store.primaryReadClient : undefined
            )
          : (store[probe] as (...rest: unknown[]) => Promise<unknown>)(where, args),
      { throwOnMiss: true }
    );
  }

  // Explicit read-your-writes entry points: route by residency to the owning store's PRIMARY
  // (writer), never a replica. A classifiable where routes directly; an unclassifiable one fans
  // out NEW→LEGACY on each store's primary (same policy as findRun's fan-out). Each store reads
  // its OWN writer, so no control-plane client crosses into another DB.
  findRunOnPrimary<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S }
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }> | null>;
  findRunOnPrimary<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I }
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }> | null>;
  findRunOnPrimary(where: Prisma.TaskRunWhereInput): Promise<TaskRun | null>;
  findRunOnPrimary(
    where: Prisma.TaskRunWhereInput,
    args?: { select?: unknown; include?: unknown }
  ): Promise<unknown> {
    const id = idFromWhere(where);
    if (id !== undefined) {
      const store = this.#routeOrNew(id);
      return (store.findRunOnPrimary as (...rest: unknown[]) => Promise<unknown>)(where, args);
    }
    return this.#findRunUnrouted(where, args, true);
  }

  // ---------------------------------------------------------------------------
  // run-ops persistence (snapshots / waitpoints / implicit joins / dependents / attempts /
  // checkpoints). Mechanical residency-routing delegates so `implements RunStore` is satisfied.
  // ---------------------------------------------------------------------------

  // Route by batchTaskRunId so the item co-resides with its BatchTaskRun and is visible to the batch
  // completion count/update (which route by batchTaskRunId). Routing by taskRunId would place the item
  // on the child's DB if child and batch residency ever diverge, and the batch would never complete.
  async createBatchTaskRunItem(
    data: { batchTaskRunId: string; taskRunId: string; status: BatchTaskRunItemStatus },
    tx?: PrismaClientOrTransaction
  ): Promise<void> {
    return (await this.#routeForWrite(data.batchTaskRunId)).createBatchTaskRunItem(data);
  }

  // Snapshot reads route by OWNING run id (a SnapshotId is a cuid, NOT classifiable). The owning
  // store hydrates `completedWaitpoints` from its own client only, so a cross-DB completing token's
  // OUTPUT is silently missing from the resume payload — re-resolve them across BOTH DBs. A
  // redis-primary snapshot has no Postgres join rows, so it skips the re-resolve (and its join query).
  async findLatestExecutionSnapshot(
    runId: string,
    client?: ReadClient,
    environmentId?: string,
    organizationId?: SnapshotReadContext,
    options?: LatestExecutionSnapshotReadOptions
  ): Promise<LatestExecutionSnapshotRead | null> {
    const owningStore = this.#routeOrNew(runId);
    const snapshot = await owningStore.findLatestExecutionSnapshot(
      runId,
      RoutingRunStore.#ownPrimary(owningStore, client),
      environmentId,
      organizationId,
      options
    );
    // A skipping read returns no completed waitpoints, which the re-resolve would read as all missing.
    if (
      snapshot &&
      !options?.skipCompletedWaitpoints &&
      !RoutingRunStore.#isRedisPrimary(snapshot.metadata)
    ) {
      await this.#reresolveCompletedWaitpointsCrossDb(
        snapshot as Record<string, unknown>,
        owningStore,
        client
      );
    }
    return snapshot;
  }

  // Unsupported metadata keeps the re-resolve rather than failing the read here.
  static #isRedisPrimary(metadata: unknown): boolean {
    try {
      return snapshotResidencyFromMetadata(metadata) === "redis-primary";
    } catch {
      return false;
    }
  }

  // Recover any cross-DB completed waitpoint MISSING from the owning store's hydration. The
  // join (CompletedWaitpoint, co-resident with the snapshot) is the source of truth for which tokens
  // completed the run; the owning store can only hydrate the ones that live on its own DB. When every
  // join id is already present we leave the array untouched (byte-identical for single-DB / the
  // co-resident steady state — no extra fan-out write); only genuinely-missing ids are resolved
  // cross-DB and appended, so a cuid token completing a run-ops run keeps its OUTPUT on the resume.
  async #reresolveCompletedWaitpointsCrossDb(
    snapshot: Record<string, unknown>,
    owningStore: RunStore,
    client?: ReadClient
  ): Promise<void> {
    const snapshotId = snapshot.id;
    if (typeof snapshotId !== "string") {
      return;
    }
    const completed = Array.isArray(snapshot.completedWaitpoints)
      ? (snapshot.completedWaitpoints as Record<string, unknown>[])
      : [];
    const present = new Set(completed.map((w) => w.id as string));
    // The join is co-resident with the snapshot, so read it from the OWNING store (the snapshot's
    // own id is a cuid and would mis-route the both-DB `findSnapshotCompletedWaitpointIds`).
    const joinIds = await owningStore.findSnapshotCompletedWaitpointIds(
      snapshotId,
      RoutingRunStore.#ownPrimary(owningStore, client)
    );
    const missing = joinIds.filter((id) => !present.has(id));
    if (missing.length === 0) {
      return; // all completed tokens co-resident → owning-store hydration is complete
    }
    const recovered = (await this.findManyWaitpoints(
      { where: { id: { in: boundedIn(missing) } } },
      client
    )) as Record<string, unknown>[];
    snapshot.completedWaitpoints = [...completed, ...recovered];
  }

  // A snapshot is co-resident with its run, so route by the OWNING run id when the `where` carries
  // one (the warm-restart `getExecutionSnapshotsSince` shape — both steps key on `runId`), mirroring
  // findLatestExecutionSnapshot. Without a runId (a by-snapshot-id-only lookup, snapshot ids are
  // cuids and NOT residency-classifiable) the snapshot can live on either DB, so fan out NEW→LEGACY
  // rather than hardcode #new — which strands every cuid run's #legacy snapshots.
  async findExecutionSnapshot<T extends Prisma.TaskRunExecutionSnapshotFindFirstArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunExecutionSnapshotFindFirstArgs>,
    client?: ReadClient,
    organizationId?: SnapshotReadContext
  ): Promise<Prisma.TaskRunExecutionSnapshotGetPayload<T> | null> {
    const runId = snapshotWhereRunId(args);
    if (runId !== undefined) {
      const store = this.#routeOrNew(runId);
      return store.findExecutionSnapshot(
        args,
        RoutingRunStore.#ownPrimary(store, client),
        organizationId
      );
    }
    const stores = this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores;
    return this.#probeFirst(stores, (store) =>
      store.findExecutionSnapshot(args, RoutingRunStore.#ownPrimary(store, client), organizationId)
    );
  }

  // Snapshot reads route by OWNING run id; merge both DBs for an open/cross-residency where.
  async findManyExecutionSnapshots<T extends Prisma.TaskRunExecutionSnapshotFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunExecutionSnapshotFindManyArgs>,
    client?: ReadClient,
    organizationId?: SnapshotReadContext
  ): Promise<Prisma.TaskRunExecutionSnapshotGetPayload<T>[]> {
    const runId = snapshotWhereRunId(args);
    if (runId !== undefined) {
      const store = this.#routeOrNew(runId);
      return store.findManyExecutionSnapshots(
        args,
        RoutingRunStore.#ownPrimary(store, client),
        organizationId
      );
    }
    const stores = this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
      store.findManyExecutionSnapshots(
        args,
        RoutingRunStore.#ownPrimary(store, client),
        organizationId
      )
    );
    return legs.flat();
  }

  async createExecutionSnapshot(
    input: CreateExecutionSnapshotInput,
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunExecutionSnapshotGetPayload<{ include: { checkpoint: true } }>> {
    // The caller's `tx` is never forwarded: the write runs on the owning store's own client,
    // which opens its own transaction to keep the snapshot and its links atomic. Same-store
    // atomicity with a sibling write (e.g. startAttempt) is achieved via runInTransaction.
    const store = await this.#routeOrNewForWrite(input.run.id);
    return store.createExecutionSnapshot(input, undefined);
  }

  // The route lives on the run's owning store (its decorated leaf), so read it there by run id.
  async readSnapshotRoute(
    runId: string,
    organizationId: string
  ): Promise<SnapshotRoute | undefined> {
    return this.#routeOrNew(runId).readSnapshotRoute(runId, organizationId);
  }

  // The pending unit lives with the run's owning store, the one runInTransaction opens on.
  async settlePendingUnit(runId: string): Promise<void> {
    return this.#routeOrNew(runId).settlePendingUnit(runId);
  }

  // The CompletedWaitpoint join co-locates with the snapshot, which co-locates with its run. When the
  // caller threads the run id (executionSnapshotSystem has it in scope), route to the run's store — no
  // fan-out. Snapshot ids are cuids (they always classify LEGACY), so absent a run id we can't route
  // by the snapshot id and must fan out to BOTH stores and merge (like findWaitpointConnectedRunIds).
  async findSnapshotCompletedWaitpointIds(
    snapshotId: string,
    client?: ReadClient,
    runId?: string,
    organizationId?: SnapshotReadContext
  ): Promise<string[]> {
    if (runId !== undefined) {
      const store = this.#routeOrNew(runId);
      return store.findSnapshotCompletedWaitpointIds(
        snapshotId,
        RoutingRunStore.#ownPrimary(store, client),
        runId,
        organizationId
      );
    }
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
      store.findSnapshotCompletedWaitpointIds(
        snapshotId,
        RoutingRunStore.#ownPrimary(store, client),
        runId,
        organizationId
      )
    );
    return uniqueStrings(legs.flat());
  }

  // As above: route to the run's store when the run id is threaded through, else fan out (the snapshot
  // lives on exactly one store, so `present` is the OR and `ids` the union).
  async findSnapshotCompletedWaitpointIdsWithPresence(
    snapshotId: string,
    client?: ReadClient,
    runId?: string,
    organizationId?: SnapshotReadContext
  ): Promise<{ present: boolean; ids: string[] }> {
    if (runId !== undefined) {
      const store = this.#routeOrNew(runId);
      return store.findSnapshotCompletedWaitpointIdsWithPresence(
        snapshotId,
        RoutingRunStore.#ownPrimary(store, client),
        runId,
        organizationId
      );
    }
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
      store.findSnapshotCompletedWaitpointIdsWithPresence(
        snapshotId,
        RoutingRunStore.#ownPrimary(store, client),
        runId,
        organizationId
      )
    );
    return {
      present: legs.some((leg) => leg.present),
      ids: uniqueStrings(legs.flatMap((leg) => leg.ids)),
    };
  }

  // Keyed by waitpointId, but the WaitpointRunConnection / CompletedWaitpoint join co-locates with the
  // RUN/snapshot — which can be on the OTHER DB from a cross-DB token — so fan out to BOTH stores and
  // merge. Dedup by value: a token mirrored onto both DBs during drain can carry the same join
  // row on each leg. Each sub-store already caps at CONNECTED_RUNS_LIMIT, but a disjoint run set on
  // each side can still make the union exceed it, so slice again after the merge.
  async findWaitpointConnectedRunIds(waitpointId: string, client?: ReadClient): Promise<string[]> {
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
      store.findWaitpointConnectedRunIds(waitpointId, RoutingRunStore.#ownPrimary(store, client))
    );
    return uniqueStrings(legs.flat()).slice(0, CONNECTED_RUNS_LIMIT);
  }

  async blockRunWithWaitpointEdges(params: {
    runId: string;
    waitpointIds: string[];
    projectId: string;
    spanIdToComplete?: string;
    batchId?: string;
    batchIndex?: number;
    tx?: PrismaClientOrTransaction;
  }): Promise<void> {
    // Route by run id; a caller-supplied `tx` is stripped so the edge write runs on the owning
    // store's own client rather than a caller-supplied (control-plane) connection.
    const { tx: _tx, ...edges } = params;
    return (await this.#routeOrNewForWrite(params.runId)).blockRunWithWaitpointEdges(edges);
  }

  // A run's blocking waitpoints mostly co-locate with the run; only a cross-tree token (a standalone
  // MANUAL token, or waitForRun across trees) lives on the other DB. When the run id is threaded
  // through, route to the run's store and fall back to the other DB for ONLY the ids absent there —
  // partitioning by found-ness so a present-but-completed id is trusted from the run's store and a
  // cross-tree pending token is still counted (never undercounted, which would prematurely unblock).
  // Absent a run id, count on each and sum (a caller with no run id in scope).
  async countPendingWaitpoints(
    waitpointIds: string[],
    client?: ReadClient,
    runId?: string
  ): Promise<number> {
    if (runId === undefined) {
      // No run id to partition on: query every distinct store and UNION by id, matching the routed
      // path below. A drain-mirrored cuid pending on both gen-1 stores must count once, not twice —
      // summing raw counts here would reintroduce the double count this method exists to remove.
      const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
      const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
        store.countPendingWaitpointsWithPresence(
          waitpointIds,
          RoutingRunStore.#ownPrimary(store, client)
        )
      );
      const union = new Set<string>();
      for (const leg of legs) {
        for (const id of leg.pendingIds) union.add(id);
      }
      return union.size;
    }

    if (waitpointIds.length === 0) {
      return 0;
    }
    const runKey = this.#routeKeyOrDefault(runId);
    const runStore = this.#shardStore(runKey);
    const { pendingIds, presentIds } = await runStore.countPendingWaitpointsWithPresence(
      waitpointIds,
      RoutingRunStore.#ownPrimary(runStore, client)
    );
    const present = new Set(presentIds);
    const missing = waitpointIds.filter((id) => !present.has(id));
    if (missing.length === 0) {
      return pendingIds.length;
    }
    const plan = this.#partitionAbsentIds(runKey, missing);
    if (plan.length === 0) {
      return pendingIds.length;
    }
    const legs = await Promise.all(
      plan.map(async ({ key, ids }) => {
        const store = this.#shardStore(key);
        const { pendingIds: found } = await store.countPendingWaitpointsWithPresence(
          ids,
          RoutingRunStore.#ownPrimary(store, client)
        );
        return { key, found };
      })
    );
    // UNION by id, never a sum of counts. A cuid mirrored onto both gen-1 stores appears twice;
    // summing it is exactly the double count that leaves pendingCount above zero forever and never
    // unblocks the run. The run store's pending set seeds the union; missing ids are disjoint from
    // it by construction. #reportDuplicateId is the tripwire for a NON-mirror two-leg return, which
    // a consistent resolveShard makes unreachable — it guards a future partition bug.
    const union = new Set(pendingIds);
    const seenFrom = new Map<string, ShardKey[]>();
    for (const { key, found } of legs) {
      for (const id of found) {
        const keys = seenFrom.get(id);
        if (keys) keys.push(key);
        else seenFrom.set(id, [key]);
        union.add(id);
      }
    }
    for (const [id, keys] of seenFrom) {
      if (keys.length > 1 && !this.#isGen1MirrorProbe(id)) {
        this.#reportDuplicateId(id, keys);
      }
    }
    return union.size;
  }

  // Fan out and union: an id lives on exactly one store in steady state (a drain-mirror can put it on
  // both), so the union of pending/present ids dedups a mirror correctly. Not on any hot path — the
  // router's countPendingWaitpoints routes to a sub-store's variant directly — but required by the
  // interface and correct for any defensive caller.
  async countPendingWaitpointsWithPresence(
    waitpointIds: string[],
    client?: ReadClient
  ): Promise<{ pendingIds: string[]; presentIds: string[] }> {
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#probeOrder, (store) =>
      store.countPendingWaitpointsWithPresence(
        waitpointIds,
        RoutingRunStore.#ownPrimary(store, client)
      )
    );
    return {
      pendingIds: uniqueStrings(legs.flatMap((leg) => leg.pendingIds)),
      presentIds: uniqueStrings(legs.flatMap((leg) => leg.presentIds)),
    };
  }

  // A waitpoint co-locates with the OWNER it points at, in priority order: an explicit
  // `coLocateWithRunId` (a DATETIME/MANUAL wait waitpoint co-locating with the run that blocks on
  // it — its minted id is always cuid, so id-shape alone always misroutes it to LEGACY), then a
  // RUN-completion owner via `completedByTaskRunId`, then a BATCH owner via
  // `completedByBatchId` (the control-plane Waitpoint→BatchTaskRun FK requires it to share the
  // batch's DB). Else fall back to the waitpoint's own id-shape.
  createWaitpoint<T extends Prisma.WaitpointCreateArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointCreateArgs>,
    tx?: PrismaClientOrTransaction,
    opts?: WaitpointColocationOptions
  ): Promise<Prisma.WaitpointGetPayload<T>> {
    const data = (args as { data?: unknown }).data;
    const ownerRunId = scalarStringField(data, "completedByTaskRunId");
    const ownerBatchId = scalarStringField(data, "completedByBatchId");
    const store = this.#waitpointWriteStore(
      opts?.coLocateWithRunId ?? ownerRunId ?? ownerBatchId,
      opts?.residency,
      RoutingRunStore.#waitpointId(data)
    );
    // Never forward the caller's tx into a routed write (it runs on the owning store's own client).
    return store.createWaitpoint(args, undefined);
  }

  // Resolve the store a waitpoint WRITE lands on, in precedence order: an explicit OWNER id
  // (coLocateWithRunId / completedBy run|batch) always wins — a co-located waitpoint inherits its
  // owner's residency by id-shape. With no owner, a STANDALONE token reads the env mint kind via the
  // `residency` hint (NEW when the env mints run-ops ids). Else fall back to the waitpoint's own
  // id-shape (always cuid → LEGACY).
  #waitpointWriteStore(
    ownerId: string | undefined,
    residency: Residency | undefined,
    waitpointId: string | undefined
  ): RunStore {
    if (ownerId !== undefined) {
      const key = this.#shardKeyOfSafe(ownerId);
      // A gen-2 shard holds only ids stamped for that shard, because a waitpoint completes on the
      // shard its own id names. Anything else stranded the blocked run: a cuid (routes to the gen-1
      // pair on completion), an id for a DIFFERENT gen-2 shard, or NO id at all — Prisma's
      // @default(cuid()) then mints a cuid on the gen-2 shard after the write. The mint layer must
      // stamp the owner's shard onto the waitpoint id, so fail loud rather than write an orphan.
      const isGen2 = key !== NEW_SHARD && key !== LEGACY_SHARD;
      if (isGen2 && (waitpointId === undefined || this.#shardKeyOfSafe(waitpointId) !== key)) {
        throw new Error(
          `RoutingRunStore: refusing to co-locate waitpoint "${waitpointId ?? "<no id>"}" onto gen-2 shard "${key}"; its id must be stamped for that shard`
        );
      }
      return this.#shardStore(key);
    }
    // `residency` names only NEW or LEGACY, so a stamped gen-2 id wins.
    const stamped = typeof waitpointId === "string" ? this.#shardKeyOfSafe(waitpointId) : undefined;
    const isGen2Stamped =
      stamped !== undefined && stamped !== NEW_SHARD && stamped !== LEGACY_SHARD;

    if (residency !== undefined && !isGen2Stamped) {
      return this.#shardStore(residency === "NEW" ? NEW_SHARD : LEGACY_SHARD);
    }
    return this.#shardStore(stamped ?? this.#idlessWaitpointShard);
  }

  upsertWaitpoint<T extends Prisma.WaitpointUpsertArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointUpsertArgs>,
    tx?: PrismaClientOrTransaction,
    opts?: WaitpointColocationOptions
  ): Promise<Prisma.WaitpointGetPayload<T>> {
    // `coLocateWithRunId` (the owning run) wins so a DATETIME/MANUAL wait waitpoint lands on its
    // run's DB; else a standalone token reads the `residency` hint; else key by create.id (always the
    // minted waitpoint id), then where.
    const waitpointId =
      RoutingRunStore.#waitpointId((args as { create?: unknown }).create) ??
      RoutingRunStore.#waitpointId((args as { where?: unknown }).where);
    const store = this.#waitpointWriteStore(opts?.coLocateWithRunId, opts?.residency, waitpointId);
    return store.upsertWaitpoint(args, undefined);
  }

  // Probe by id (drain may have relocated it); an idempotency-key lookup with no id routes by
  // `coLocateWithRunId` (the owning run's store — a per-run dedup of a co-resident wait), else
  // falls back to NEW-then-LEGACY.
  async findWaitpoint<T extends Prisma.WaitpointFindFirstArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointFindFirstArgs>,
    client?: ReadClient,
    opts?: WaitpointColocationOptions
  ): Promise<Prisma.WaitpointGetPayload<T> | null> {
    const id = RoutingRunStore.#waitpointId((args as { where?: unknown }).where);
    // A colocated lookup (no id, resolved via `coLocateWithRunId`) is the (env,idempotencyKey) dedup
    // probe of createDateTimeWaitpoint/createManualWaitpoint: read-your-writes within the owning
    // run/tree. On a retry it must observe attempt 1's just-written waitpoint to short-circuit, so it
    // reads the owning store's PRIMARY — the replica can lag and miss it, re-arming/re-blocking the run.
    const coLocatedDedup = id === undefined && opts?.coLocateWithRunId !== undefined;
    const store =
      id !== undefined
        ? await this.#resolveWaitpointStore(id, client !== undefined)
        : opts?.coLocateWithRunId !== undefined
          ? this.#routeOrNew(opts.coLocateWithRunId)
          : undefined;
    const row =
      store !== undefined
        ? ((await store.findWaitpoint(
            args,
            coLocatedDedup ? store.primaryReadClient : RoutingRunStore.#ownPrimary(store, client)
          )) as Record<string, unknown> | null)
        : ((await this.#probeFirst(
            this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores,
            (probed) => probed.findWaitpoint(args, RoutingRunStore.#ownPrimary(probed, client))
          )) as Record<string, unknown> | null);
    return row as Prisma.WaitpointGetPayload<T> | null;
  }

  // Read-after-write on the owning store's primary. Only the unblock re-read uses this — a bare
  // `{ where: { id } }` with no relation projection — so it routes to the owning store by id and
  // delegates.
  async findWaitpointOnPrimary<T extends Prisma.WaitpointFindFirstArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointFindFirstArgs>
  ): Promise<Prisma.WaitpointGetPayload<T> | null> {
    const id = RoutingRunStore.#waitpointId((args as { where?: unknown }).where);
    // The id-less arm takes the ROUTE default, not the waitpoint default. Only the unblock re-read
    // calls this, and it always carries an id, so the arm is unreachable today.
    const store =
      id !== undefined
        ? await this.#resolveWaitpointStore(id, true)
        : this.#shardStore(this.#idlessRouteShard);
    return store.findWaitpointOnPrimary(args);
  }

  async findManyWaitpoints<T extends Prisma.WaitpointFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointFindManyArgs>,
    client?: ReadClient,
    runId?: string
  ): Promise<Prisma.WaitpointGetPayload<T>[]> {
    const rows = (await this.#collectManyWaitpoints(
      args as Record<string, unknown>,
      client,
      runId
    )) as Prisma.WaitpointGetPayload<T>[];
    return rows;
  }

  // Collect the waitpoint rows. With a run id
  // in scope and a bounded id set, route to the run's store and fall back for ONLY the ids missing
  // there. The fallback targets come from #partitionAbsentIds: a gen-2 id to its own shard, a cuid
  // to BOTH gen-1 stores. The cuid legs are not disjoint, so the fallback rows are merged by id.
  // Otherwise (no bounded id set) fan out to every store and dedup by id NEW-wins.
  async #collectManyWaitpoints(
    scalarArgs: Record<string, unknown>,
    client: ReadClient | undefined,
    runId: string | undefined,
    stores?: Legs
  ): Promise<Record<string, unknown>[]> {
    if (runId !== undefined) {
      const requestedIds = idListFromWhere((scalarArgs.where ?? {}) as Prisma.TaskRunWhereInput);
      if (requestedIds !== undefined) {
        const runKey = this.#routeKeyOrDefault(runId);
        const runStore = this.#shardStore(runKey);
        const fromRun = (await runStore.findManyWaitpoints(
          scalarArgs as Prisma.WaitpointFindManyArgs,
          RoutingRunStore.#ownPrimary(runStore, client)
        )) as Record<string, unknown>[];
        const foundIds = new Set(
          fromRun.map((w) => w.id).filter((id): id is string => typeof id === "string")
        );
        const missing = requestedIds.filter((id) => !foundIds.has(id));
        if (missing.length === 0) {
          return fromRun;
        }
        // Same partition as countPendingWaitpoints: a gen-2 missing id goes to its own shard, a
        // cuid to both gen-1 stores. The cuid legs are NOT disjoint, so merge by id (a drain mirror
        // appears once) rather than concatenate.
        const plan = this.#partitionAbsentIds(runKey, missing);
        if (plan.length === 0) {
          return fromRun;
        }
        const legs = await Promise.all(
          plan.map(async ({ key, ids }) => {
            const store = this.#shardStore(key);
            return {
              key,
              rows: (await store.findManyWaitpoints(
                narrowArgsToIds(scalarArgs, ids) as Prisma.WaitpointFindManyArgs,
                RoutingRunStore.#ownPrimary(store, client)
              )) as Record<string, unknown>[],
            };
          })
        );
        return [...fromRun, ...this.#mergeById(legs)];
      }
      // No bounded id set to partition on → fall through to the fan-out path.
    }

    // A token mirrored onto both DBs during drain appears in BOTH legs; #mergeById dedups by id in
    // #precedence order, so the highest-authority copy wins. Without this, edge-waitpoint hydration
    // could read a stale LEGACY status and strand the run.
    const fanStores =
      stores ??
      (this.#hasMemoryDb
        ? await this.#gatedStores(scalarArgs.where, [runId])
        : this.#distinctStores);
    const legs = await this.#fanOut(fanStores, this.#precedence, async (store, key) => ({
      key,
      rows: (await store.findManyWaitpoints(
        scalarArgs as Prisma.WaitpointFindManyArgs,
        RoutingRunStore.#ownPrimary(store, client)
      )) as Record<string, unknown>[],
    }));
    return this.#mergeById(legs);
  }

  async updateWaitpoint<T extends Prisma.WaitpointUpdateArgs>(
    args: Prisma.SelectSubset<T, Prisma.WaitpointUpdateArgs>,
    tx?: PrismaClientOrTransaction,
    opts?: WaitpointColocationOptions
  ): Promise<Prisma.WaitpointGetPayload<T>> {
    // An update keyed by waitpoint id resolves to where the row lives; a `coLocateWithRunId` hint
    // (the idempotency-key rotation arm, where the row was just co-located with its run) routes by
    // the owning run's store.
    const id = RoutingRunStore.#waitpointId((args as { where?: unknown }).where);
    const store =
      id !== undefined
        ? await this.#resolveWaitpointStore(id)
        : opts?.coLocateWithRunId !== undefined
          ? this.#routeOrNew(opts.coLocateWithRunId)
          : await this.#resolveWaitpointStore(undefined);
    return store.updateWaitpoint(args, undefined);
  }

  async markWaitpointCompleted(
    waitpointId: string,
    completion: {
      output?: { value?: string; type?: string; isError?: boolean };
      completedAt?: Date;
    }
  ): Promise<Prisma.BatchPayload> {
    // Always keyed by a single waitpointId, so it routes straight to the owning store (never fans out)
    // and applies exactly once. The method takes no caller transaction (see the interface), so there is
    // nothing to honor or drop across the DB boundary.
    const store = await this.#resolveWaitpointStore(waitpointId);
    return store.markWaitpointCompleted(waitpointId, completion);
  }

  // Residency guard: selects the owning store by waitpointId.
  async forWaitpointCompletion(
    waitpointId: string,
    context: ForWaitpointCompletionContext
  ): Promise<RunStore> {
    // A gen-2 waitpoint's row lives on the shard its id names. The three legacy pins encode "the one
    // non-NEW store", a gen-1 idea, so a gen-2 id OVERRIDES them: honouring the pin would send the
    // completion write to legacy, match zero rows, and strand the blocked run. A gen-2 id is also
    // directly routable, so it takes no probe.
    const idKey = this.#shardKeyOfSafe(waitpointId);
    const isGen2 = idKey !== NEW_SHARD && idKey !== LEGACY_SHARD;
    if (isGen2) {
      return this.#shardStore(idKey);
    }
    const preferredKey =
      context.treeOwnerResidency === "LEGACY" ||
      context.isCrossTreeIdempotency === true ||
      context.hasLegacyParent === true
        ? LEGACY_SHARD
        : idKey;
    const preferred = this.#shardStore(preferredKey);
    // Resolve to where a CUID waitpoint ACTUALLY lives: a migrated run's waitpoint can be on NEW
    // with a LEGACY-classified id (or vice versa), so verify and fall back across the gen-1 pair
    // rather than route by id-shape alone and miss it (which leaves the blocked run stuck forever).
    // This guard selects the store a WRITE (markWaitpointCompleted, as
    // LegacyPostgresWaitpointCoordinator.complete does) then lands on, so it must probe each store's
    // PRIMARY: a just-created waitpoint the replica has not caught up on would otherwise mis-resolve
    // the owner and strand the run.
    if (
      await preferred.findWaitpoint({ where: { id: waitpointId } }, preferred.primaryReadClient)
    ) {
      return preferred;
    }
    for (const { key, store } of this.#gen1PairExcept(preferredKey)) {
      if (await store.findWaitpoint({ where: { id: waitpointId } }, store.primaryReadClient)) {
        this.#metrics.recordWaitpointProbeFallback(preferredKey, key);
        return store;
      }
    }
    return preferred;
  }

  // An edge (TaskRunWaitpoint) co-locates with its RUN, not its waitpoint, so a read keyed by
  // `waitpointId` (the completion fan-out) OR `taskRunId` must query BOTH stores and dedup by
  // edge `id` — routing to where the waitpoint lives would miss an edge on the run's DB and
  // strand that run forever. Dedup is a no-op in steady state; it guards the copy→fence window.
  //
  // The edge's `waitpoint` relation can also straddle DBs (a cuid MANUAL/DATETIME token
  // blocking a run-ops run; a drain-relocated token). A single store hydrates it from its own
  // client only → a cross-DB target resolves to null → the run hangs or its resume
  // output is silently dropped. So the router strips that relation key from the per-leg
  // query (scalar edges only) and re-resolves it across BOTH stores here.
  async findManyTaskRunWaitpoints<T extends Prisma.TaskRunWaitpointFindManyArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunWaitpointFindManyArgs>,
    client?: ReadClient
  ): Promise<Prisma.TaskRunWaitpointGetPayload<T>[]> {
    const { scalarArgs, waitpoint } = splitEdgeRelationProjection(args as Record<string, unknown>);

    // An edge always co-locates with its RUN (blockRunWithWaitpointEdges routes the write by runId),
    // so a read keyed by a classifiable `taskRunId` routes to that run's store — no fan-out, no dedup.
    // Only a `waitpointId`/`batchId` predicate (no run id) still fans across both stores.
    const taskRunId = whereFieldString(
      (args.where as { taskRunId?: Prisma.TaskRunWhereInput["id"] } | undefined)?.taskRunId
    );
    // One gate decision per call, shared by the fan-out and the waitpoint hydration.
    let decision: Promise<Legs> | undefined;
    const gatedStores = () => (decision ??= this.#gatedStores(args.where));
    let edges: Record<string, unknown>[];
    if (taskRunId !== undefined) {
      const store = this.#routeOrNew(taskRunId);
      edges = (await store.findManyTaskRunWaitpoints(
        scalarArgs as typeof args,
        RoutingRunStore.#ownPrimary(store, client)
      )) as Record<string, unknown>[];
    } else {
      const stores = this.#hasMemoryDb ? await gatedStores() : this.#distinctStores;
      const legs = await this.#fanOut(stores, this.#precedence, async (store, key) => ({
        key,
        rows: (await store.findManyTaskRunWaitpoints(
          scalarArgs as typeof args,
          RoutingRunStore.#ownPrimary(store, client)
        )) as Record<string, unknown>[],
      }));
      edges = this.#mergeById(legs);
    }

    if (waitpoint) {
      await this.#hydrateEdgeWaitpointsCrossDb(edges, waitpoint, client, gatedStores);
    }
    return edges as Prisma.TaskRunWaitpointGetPayload<T>[];
  }

  // Resolve each edge's `waitpoint` from its scalar `waitpointId` across BOTH stores (the token can
  // live on either DB). A blocking edge whose waitpoint resolves on NEITHER DB is a hard error: the
  // run would otherwise hang forever (or be wrongly treated as completed) on a null status.
  async #hydrateEdgeWaitpointsCrossDb(
    edges: Record<string, unknown>[],
    projection: SubProjection,
    client: ReadClient | undefined,
    gatedStores: () => Promise<Legs>
  ): Promise<void> {
    const ids = uniqueStrings(edges.map((e) => e.waitpointId));
    if (ids.length === 0) {
      return;
    }
    const stores = this.#hasMemoryDb ? await gatedStores() : this.#distinctStores;
    const waitpoints = await this.#collectManyWaitpoints(
      { where: { id: { in: boundedIn(ids) } } },
      client,
      undefined,
      stores
    );
    const byId = new Map(waitpoints.map((w) => [w.id as string, w]));
    for (const edge of edges) {
      const id = edge.waitpointId as string | undefined;
      const wp = id ? byId.get(id) : undefined;
      if (id && !wp) {
        throw new Error(
          `findManyTaskRunWaitpoints: blocking waitpoint ${id} (edge ${String(
            edge.id
          )}) not found on either run-ops DB`
        );
      }
      edge.waitpoint = applyEdgeProjection(wp ?? null, projection);
    }
  }

  async deleteManyTaskRunWaitpoints(
    args: Prisma.TaskRunWaitpointDeleteManyArgs,
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.BatchPayload> {
    // An edge always co-locates with its RUN, so a delete keyed by a classifiable `taskRunId` routes
    // to that run's store — no fan-out. Only a `waitpointId`-keyed delete (no run id) still deletes
    // from both stores. The caller's `tx` is never forwarded — each leg deletes on its own client.
    const taskRunId = whereFieldString(
      (args.where as { taskRunId?: Prisma.TaskRunWhereInput["id"] } | undefined)?.taskRunId
    );
    if (taskRunId !== undefined) {
      return (await this.#routeOrNewForWrite(taskRunId)).deleteManyTaskRunWaitpoints(args);
    }
    const stores = this.#hasMemoryDb
      ? await this.#gatedStores(args.where, undefined, "write")
      : this.#distinctStores;
    return this.#sumCounts(stores, (store) => store.deleteManyTaskRunWaitpoints(args));
  }

  findTaskRunAttempt<T extends Prisma.TaskRunAttemptFindFirstArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunAttemptFindFirstArgs>,
    client?: ReadClient
  ): Promise<Prisma.TaskRunAttemptGetPayload<T> | null> {
    const runId = whereFieldString(args.where?.taskRunId as Prisma.TaskRunWhereInput["id"]);
    if (runId !== undefined) {
      // Residency-classifiable run id present: route to the owning store. Never forward the
      // caller's client verbatim (it is the control-plane handle); its presence resolves to the
      // owning store's OWN primary.
      const store = this.#routeOrNew(runId);
      return store.findTaskRunAttempt(args, RoutingRunStore.#ownPrimary(store, client));
    }
    // No classifiable run id (no taskRunId, or complex filter): fan out NEW-first → LEGACY.
    return this.#findTaskRunAttemptUnrouted(args, client);
  }

  async #findTaskRunAttemptUnrouted<T extends Prisma.TaskRunAttemptFindFirstArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunAttemptFindFirstArgs>,
    client?: ReadClient
  ): Promise<Prisma.TaskRunAttemptGetPayload<T> | null> {
    const stores = this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores;
    return this.#probeFirst(stores, (store) =>
      store.findTaskRunAttempt(args, RoutingRunStore.#ownPrimary(store, client))
    );
  }

  // Co-locate the checkpoint with its OWNING run so the run-routed snapshot's `checkpointId` FK
  // resolves on the same DB. Route by `ownerRunId`; the caller's `tx` is never forwarded (the
  // write runs on the owning store's own client).
  async createTaskRunCheckpoint<T extends Prisma.TaskRunCheckpointCreateArgs>(
    args: Prisma.SelectSubset<T, Prisma.TaskRunCheckpointCreateArgs>,
    ownerRunId?: string,
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.TaskRunCheckpointGetPayload<T>> {
    // A create is a mint decision the mint layer owns. Defaulting to NEW was harmless with one
    // dedicated store; at N it is a silent write to the wrong shard, and the run-routed snapshot's
    // checkpointId FK then resolves on a different database. Fail loud instead.
    if (ownerRunId === undefined) {
      throw new Error("createTaskRunCheckpoint requires ownerRunId to route");
    }
    const store = this.#route(ownerRunId);
    return store.createTaskRunCheckpoint(args, ownerRunId, undefined);
  }

  async findTaskRunCheckpointById(
    checkpointId: string,
    ownerRunId: string,
    client?: ReadClient
  ): Promise<Prisma.TaskRunCheckpointGetPayload<{}> | null> {
    // Co-located with its owner run, so route by ownerRunId and read that store's own primary.
    const store = this.#route(ownerRunId);
    return store.findTaskRunCheckpointById(
      checkpointId,
      ownerRunId,
      RoutingRunStore.#ownPrimary(store, client)
    );
  }

  async createStateHeldCheckpoint(
    data: StateHeldCheckpointInput,
    ownerRunId: string,
    snapshotRoute: SnapshotRouteWire
  ): Promise<Prisma.TaskRunCheckpointGetPayload<{}>> {
    const store = this.#route(ownerRunId);
    return store.createStateHeldCheckpoint(data, ownerRunId, snapshotRoute);
  }

  // ---------------------------------------------------------------------------
  // BatchTaskRun (run-ops). Route by id-shape: run-ops id→NEW, cuid→LEGACY.
  // ---------------------------------------------------------------------------

  async markBatchWaitpointOnStore(batchId: string, waitpointId: string): Promise<void> {
    return (await this.#routeForWrite(batchId)).markBatchWaitpointOnStore(batchId, waitpointId);
  }

  async createBatchTaskRun(
    data: CreateBatchTaskRunData,
    tx?: PrismaClientOrTransaction
  ): Promise<BatchTaskRun> {
    // Route by the batch's classifiable internal id: run-ops id→NEW, cuid→LEGACY. The caller's
    // `tx` is never forwarded — the create runs on the owning store's own client so the batch and
    // its co-resident child runs/items land on the same DB. A create with no id is a mint decision
    // the mint layer must have made; at N a silent NEW default is a wrong-shard write, so fail loud.
    if (data.id === undefined) {
      throw new Error("createBatchTaskRun requires data.id to route");
    }
    const store = await this.#routeForWrite(data.id);
    return store.createBatchTaskRun(data, undefined);
  }

  updateBatchTaskRun<S extends Prisma.BatchTaskRunSelect>(
    args: {
      where: Prisma.BatchTaskRunWhereUniqueInput;
      data: Prisma.BatchTaskRunUpdateInput;
      select: S;
    },
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.BatchTaskRunGetPayload<{ select: S }>> {
    const id =
      typeof args.where.id === "string" ? args.where.id : (args.where.friendlyId ?? undefined);
    // The caller's `tx` is never forwarded — the update runs on the owning store's own client so
    // it targets the DB the batch actually lives on. Mirrors the by-id waitpoint-write routing.
    const store = this.#routeOrNew(id);
    return store.updateBatchTaskRun(args, undefined);
  }

  // Batches can be written to either DB by different create paths (runEngine routes by id;
  // batchTriggerV3 writes raw to the control-plane), so probe NEW first then LEGACY rather
  // than strict id-routing, which would miss a run-ops-id batch resident on the control-plane.
  async findBatchTaskRunById<T extends Prisma.BatchTaskRunInclude = {}>(
    id: string,
    args?: { include?: T },
    client?: ReadClient
  ): Promise<Prisma.BatchTaskRunGetPayload<{ include: T }> | null> {
    // Never forward the caller's client verbatim (a cross-DB probe with one shared client can
    // only reach one DB); its presence resolves each leg to that store's OWN primary.
    const read = (store: RunStore) =>
      store.findBatchTaskRunById(id, args, RoutingRunStore.#ownPrimary(store, client));

    // Above two stores the probe is parallel, so every by-id read (one per batch item on the
    // trigger path) hit every primary. A run-ops or gen-2 id names its home, and every create path
    // writes the batch there, so ask the home first and probe the rest only on a miss. The home is
    // also the highest-precedence store that can hold such an id, so a dual-resident batch resolves
    // to the same row the parallel probe picked. A cuid can live on NEW (window batches), so it and
    // a MemoryDB id keep the full probe, as does an id whose shard is not configured.
    return this.#findBatchHomeFirst(id, read);
  }

  /** `findBatchTaskRunById` narrowed to the options column, with the same home-first probe. */
  async findBatchTaskRunOptionsById(
    id: string,
    client?: ReadClient
  ): Promise<Pick<BatchTaskRun, "options"> | null> {
    return this.#findBatchHomeFirst(id, (store: RunStore) =>
      store.findBatchTaskRunOptionsById(id, RoutingRunStore.#ownPrimary(store, client))
    );
  }

  // Read a batch by id: the home store first, the rest only on a miss (see findBatchTaskRunById).
  async #findBatchHomeFirst<R>(
    id: string,
    read: (store: RunStore) => Promise<R | null>
  ): Promise<R | null> {
    const home = this.#batchHomeLeg(id);
    let homeFailed = false;
    let homeError: unknown;
    if (home !== undefined) {
      try {
        const found = await read(home.store);
        if (found != null) return found;
      } catch (error) {
        // As in the parallel probe, a failed leg must not hide a row another store holds: keep the
        // error and surface it only when no other store returns the batch.
        homeFailed = true;
        homeError = error;
      }
    }
    const gated = this.#hasMemoryDb
      ? await this.#gatedStores(undefined, [id])
      : this.#distinctStores;
    // Filter by the home's canonical key, not by store object: an alias is a separate object over
    // its target's database.
    const stores = home === undefined ? gated : gated.filter((leg) => leg.key !== home.key);
    if (stores.length === 0) {
      if (homeFailed) throw homeError;
      return null;
    }
    let found: R | null;
    try {
      // The rest of an N-store probe stays parallel even when only two legs remain, so a failed
      // leg cannot end the probe before a later hit and precedence still picks the winner.
      found = await this.#probeFirst(stores, read, {
        alarmOnDuplicate: false,
        parallel: home !== undefined,
      });
    } catch (error) {
      throw homeFailed ? homeError : error;
    }
    if (found == null && homeFailed) throw homeError;
    return found;
  }

  // The leg a by-id batch read asks first, keyed by its canonical (alias-resolved) shard key, or
  // undefined when the id does not name one: a cuid (LEGACY), a MemoryDB id, an unconfigured
  // shard, or the two-store topology, whose sequential probe already asks NEW first and stops on a
  // hit.
  #batchHomeLeg(id: string): { key: ShardKey; store: RunStore } | undefined {
    if (this.#distinctStores.length <= 2) return undefined;
    const key = this.#shardKeyOfSafe(id);
    if (key === LEGACY_SHARD || key === MEMORYDB_SHARD_KEY || !this.#shards.has(key)) {
      return undefined;
    }
    const canonical =
      this.#waitpointKeyAliasShards.find((shard) => shard.key === key)?.aliasOf ?? key;
    // An alias of LEGACY is read like a direct LEGACY id, with the full probe: the probe's miss
    // path answers from its LEGACY leg, so removing that leg would read LEGACY a second time.
    if (canonical === MEMORYDB_SHARD_KEY || canonical === LEGACY_SHARD) return undefined;
    this.#shardStoreRoutedById(key);
    return { key: canonical, store: this.#shardStore(canonical) };
  }

  // Env-scoped friendlyId probe; no id-routing because cuid-on-NEW window batches exist.
  async findBatchTaskRunByFriendlyId<T extends Prisma.BatchTaskRunInclude = {}>(
    friendlyId: string,
    environmentId: string,
    args?: { include?: T },
    client?: ReadClient
  ): Promise<Prisma.BatchTaskRunGetPayload<{ include: T }> | null> {
    // Never forward the caller's client verbatim; its presence resolves each leg to that
    // store's OWN primary.
    const stores = this.#hasMemoryDb
      ? await this.#gatedStores(undefined, [friendlyId])
      : this.#distinctStores;
    return this.#probeFirst(
      stores,
      (store) =>
        store.findBatchTaskRunByFriendlyId(
          friendlyId,
          environmentId,
          args,
          RoutingRunStore.#ownPrimary(store, client)
        ),
      { alarmOnDuplicate: false }
    );
  }

  // ---------------------------------------------------------------------------
  // Batch residency — route every batch op by the batch id so a run-ops id
  // batch + its items co-reside on NEW with its child runs (the TaskRun.batchId and
  // BatchTaskRunItem.batchTaskRunId FKs resolve locally).
  // ---------------------------------------------------------------------------

  // Idempotency probe — no classifiable id (env+key), so fan out NEW→LEGACY.
  async findBatchTaskRunByIdempotencyKey<T extends Prisma.BatchTaskRunInclude = {}>(
    environmentId: string,
    idempotencyKey: string,
    args?: { include?: T },
    client?: ReadClient
  ): Promise<Prisma.BatchTaskRunGetPayload<{ include: T }> | null> {
    // Never forward the caller's client verbatim; its presence resolves each leg to that
    // store's OWN primary.
    const stores = this.#hasMemoryDb ? await this.#gatedStores(undefined) : this.#distinctStores;
    return this.#probeFirst(
      stores,
      (store) =>
        store.findBatchTaskRunByIdempotencyKey(
          environmentId,
          idempotencyKey,
          args,
          RoutingRunStore.#ownPrimary(store, client)
        ),
      { alarmOnDuplicate: false }
    );
  }

  // Route by `where.id` when scalar; else (e.g. status filter) fan out to both and sum.
  async updateManyBatchTaskRun(
    args: Prisma.BatchTaskRunUpdateManyArgs,
    tx?: PrismaClientOrTransaction
  ): Promise<Prisma.BatchPayload> {
    const id = RoutingRunStore.#scalarId(args.where);
    if (id !== undefined) {
      const store = this.#routeOrNew(id);
      return store.updateManyBatchTaskRun(args, undefined);
    }
    const stores = this.#hasMemoryDb
      ? await this.#gatedStores(args.where, undefined, "write")
      : this.#distinctStores;
    return this.#sumCounts(stores, (store) => store.updateManyBatchTaskRun(args));
  }

  // Items co-reside with their batch — route by `batchTaskRunId`, no fan-out.
  countBatchTaskRunItems(
    where: { batchTaskRunId: string; status?: BatchTaskRunItemStatus },
    client?: ReadClient
  ): Promise<number> {
    // Never forward the caller's client verbatim (a run-ops batch routes to NEW, so a forwarded
    // control-plane client would count items on the wrong DB → 0/wrong count); its presence
    // resolves to the owning store's OWN primary.
    const store = this.#routeOrNew(where.batchTaskRunId);
    return store.countBatchTaskRunItems(where, RoutingRunStore.#ownPrimary(store, client));
  }

  // ---------------------------------------------------------------------------
  // WaitpointTag — a standalone entity (no run/waitpoint FK) keyed by (environmentId, name).
  // ---------------------------------------------------------------------------

  // Callers never mint a tag id (defaults to cuid), so a tag write always resolves LEGACY
  // today — deliberately single-homed, like standalone waitpoint tokens. If tag-id minting is ever made
  // residency-aware, findManyWaitpointTags must de-dupe by (environmentId, name) or names will duplicate.
  upsertWaitpointTag(
    data: { environmentId: string; name: string; projectId: string; id?: string },
    tx?: PrismaClientOrTransaction,
    residency?: Residency,
    shardKey?: ShardKey
  ): Promise<WaitpointTag> {
    // No owning run; route by the env's residency hint when present, else a minted id-shape, else
    // fall back to LEGACY (same precedence as a standalone waitpoint). Caller tx is never forwarded.
    //
    const store =
      shardKey !== undefined && shardKey !== NEW_SHARD && shardKey !== LEGACY_SHARD
        ? this.#shardStore(shardKey)
        : this.#waitpointWriteStore(undefined, residency, data.id);
    return store.upsertWaitpointTag(data, undefined);
  }

  // Both keys, in order. Drain can mirror a tag onto NEW keeping its id, and NEW wins. Then by
  // name, because the per-database unique index lets a store mint its own cuid for a tag it has
  // not seen. Dropping a row is safe: nothing reads a tag's id.
  #mergeTags<R extends Record<string, unknown>>(legs: Array<{ key: ShardKey; rows: R[] }>): R[] {
    const survivors = this.#mergeById(legs);
    const survivorSet = new Set<R>(survivors as R[]);

    // Survivors only, so a stale mirror cannot win its name back.
    const winnerByName = new Map<string, R>();
    for (const { rows } of legs) {
      for (const row of rows) {
        if (!survivorSet.has(row)) continue;
        const key = RoutingRunStore.#tagNameKey(row);
        if (key !== undefined) winnerByName.set(key, row);
      }
    }

    // Filter, not rebuild: position matters when `orderBy` is absent.
    return (survivors as R[]).filter((row) => {
      const key = RoutingRunStore.#tagNameKey(row);
      return key === undefined || winnerByName.get(key) === row;
    });
  }

  static #tagNameKey(row: Record<string, unknown>): string | undefined {
    const environmentId = row.environmentId;
    const name = row.name;
    return typeof environmentId === "string" && typeof name === "string"
      ? `${environmentId}\u0000${name}`
      : undefined;
  }

  // A tag keyed by (environmentId, name) can exist on BOTH DBs for one env (dual-resident, no
  // id-shape signal), so fan out NEW→LEGACY and de-dupe by id (NEW wins, matching the router's
  // NEW-wins invariant). take/skip are widened per-leg then re-imposed globally after the merge,
  // mirroring the run-list open-predicate fan-out (#findRunsOpen + finalizeRows).
  async findManyWaitpointTags(
    args: {
      where: Prisma.WaitpointTagWhereInput;
      orderBy?:
        | Prisma.WaitpointTagOrderByWithRelationInput
        | Prisma.WaitpointTagOrderByWithRelationInput[];
      take?: number;
      skip?: number;
    },
    client?: ReadClient
  ): Promise<WaitpointTag[]> {
    const skip = args.skip ?? 0;
    // Each leg must return enough rows for the post-merge slice: drop skip per-leg (re-imposed
    // globally below) and, when bounded, widen take to skip+take.
    const perLeg = {
      ...args,
      skip: 0,
      ...(args.take != null ? { take: skip + args.take } : {}),
    };
    const stores = this.#hasMemoryDb ? await this.#gatedStores(args.where) : this.#distinctStores;
    const legs = await this.#fanOut(stores, this.#precedence, async (store, key) => ({
      key,
      rows: (await store.findManyWaitpointTags(
        perLeg,
        RoutingRunStore.#ownPrimary(store, client)
      )) as unknown as Array<Record<string, unknown>>,
    }));
    const deduped = this.#mergeTags(legs) as unknown as WaitpointTag[];
    const merged = args.orderBy
      ? (sortByOrderBy(
          deduped as unknown as Array<Record<string, unknown>>,
          args.orderBy as unknown as NonNullable<FindRunsArgs["orderBy"]>
        ) as unknown as WaitpointTag[])
      : deduped;
    return merged.slice(skip, args.take != null ? skip + args.take : undefined);
  }

  // Extract a scalar string `id` from a `{ id }` / `{ id: { equals } }` where; undefined otherwise.
  static #scalarId(where: unknown): string | undefined {
    return RoutingRunStore.#scalarField(where, "id");
  }

  static #scalarField(where: unknown, field: string): string | undefined {
    if (!where || typeof where !== "object") return undefined;
    const value = (where as Record<string, unknown>)[field];
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "equals" in value) {
      const eq = (value as { equals?: unknown }).equals;
      return typeof eq === "string" ? eq : undefined;
    }
    return undefined;
  }
}

// Distinguish a select/include args object from a ReadClient in the overloaded read
// signatures: only an args object carries `select`/`include`. Returns the args (to pass
// through) or undefined (so the routed store uses its own client), never the client.
function selectOrIncludeArgs(
  argsOrClient: { select?: unknown; include?: unknown } | unknown
): { select?: unknown; include?: unknown } | undefined {
  if (
    argsOrClient &&
    typeof argsOrClient === "object" &&
    ("select" in argsOrClient || "include" in argsOrClient)
  ) {
    return argsOrClient as { select?: unknown; include?: unknown };
  }
  return undefined;
}

// A read-your-writes call passes a WRITER or ambient tx, whose just-written row must be read back
// before the replica has it. Recover the caller's client from the overloaded read args — slot two
// when it isn't a `{ select | include }` object, else slot three — and report whether it warrants
// escalation to the owning primary. A branded replica does NOT: it can't be forwarded across DBs,
// but it signals a replica-intended read, so the owning store keeps its own replica (read scaling).
function readYourWrites(
  argsOrClient: { select?: unknown; include?: unknown } | ReadClient | unknown,
  client: ReadClient | undefined
): boolean {
  const passedClient =
    selectOrIncludeArgs(argsOrClient) === undefined ? (argsOrClient ?? client) : client;
  return passedClient != null && !isReadReplicaClient(passedClient);
}

// Read a plain scalar string field off a create-data object (e.g. `data.completedByTaskRunId`).
function scalarStringField(data: unknown, field: string): string | undefined {
  if (!data || typeof data !== "object") {
    return undefined;
  }
  const value = (data as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

function whereFieldString(field: Prisma.TaskRunWhereInput["id"]): string | undefined {
  if (typeof field === "string") {
    return field;
  }
  if (field && typeof field === "object" && "equals" in field && typeof field.equals === "string") {
    return field.equals;
  }
  return undefined;
}

// Extract a scalar `runId` from a snapshot find `args.where` (the warm-restart reads key on it).
function snapshotWhereRunId(args: unknown): string | undefined {
  const where = args && typeof args === "object" ? (args as { where?: unknown }).where : undefined;
  if (!where || typeof where !== "object") {
    return undefined;
  }
  return whereFieldString((where as { runId?: Prisma.TaskRunWhereInput["id"] }).runId);
}

function idFromWhere(where: Prisma.TaskRunWhereInput): string | undefined {
  // Route by internal id when present, else by friendlyId. Both classify identically
  // (the classifier strips the `run_` prefix), so a read keyed on friendlyId (the common
  // presenter case) routes to the owning store instead of falling back to the new store.
  return whereFieldString(where.id) ?? whereFieldString(where.friendlyId);
}

type FindRunsArgs = {
  where: Prisma.TaskRunWhereInput;
  select?: unknown;
  include?: unknown;
  orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
  take?: number;
  skip?: number;
  cursor?: Prisma.TaskRunWhereUniqueInput;
};

// The bounded internal-id set a `where` targets, or undefined for an open predicate.
// Only `id` (the residency-classifiable internal id) qualifies for the partitioned path.
function idListFromWhere(where: Prisma.TaskRunWhereInput): string[] | undefined {
  const id = where.id;
  if (typeof id === "string") return [id];
  if (id && typeof id === "object") {
    if ("in" in id && Array.isArray(id.in)) {
      const strings = id.in.filter((x): x is string => typeof x === "string");
      return strings.length === id.in.length ? strings : undefined;
    }
    if ("equals" in id && typeof id.equals === "string") return [id.equals];
  }
  return undefined;
}

function friendlyIdListFromWhere(where: Prisma.TaskRunWhereInput): string[] | undefined {
  const friendlyId = where.friendlyId;
  if (typeof friendlyId === "string") return [friendlyId];
  if (
    friendlyId &&
    typeof friendlyId === "object" &&
    "in" in friendlyId &&
    Array.isArray(friendlyId.in)
  ) {
    const strings = friendlyId.in.filter((x): x is string => typeof x === "string");
    return strings.length === friendlyId.in.length ? strings : undefined;
  }
  return undefined;
}

function narrowToIds(args: FindRunsArgs, ids: string[]): FindRunsArgs {
  return { ...args, where: { ...args.where, id: { in: boundedIn(ids) } } };
}

// Clone find-many args, replacing the `id` filter with `{ in: ids }` while keeping any other `where`
// conditions and the projection/ordering intact. Used to re-query only the ids missing on the first leg.
function narrowArgsToIds(args: Record<string, unknown>, ids: string[]): Record<string, unknown> {
  return {
    ...args,
    where: { ...((args.where as Record<string, unknown>) ?? {}), id: { in: boundedIn(ids) } },
  };
}

// A caller sub-select for an edge relation: `{ select?, include? }`, `true` for a bare `key: true`,
// or undefined when not requested.
type SubProjection = { select?: any; include?: any } | true | undefined;

// Split a TaskRunWaitpoint `findMany` args into the scalar args sent to each leg (the `waitpoint`
// relation key removed, the keying scalars + `id` ensured present) and the requested
// relation sub-projection the router resolves cross-DB.
function splitEdgeRelationProjection(args: Record<string, unknown>): {
  scalarArgs: Record<string, unknown>;
  waitpoint: SubProjection;
} {
  const select = args.select as Record<string, unknown> | undefined;
  const include = args.include as Record<string, unknown> | undefined;

  if (select && "waitpoint" in select) {
    const { waitpoint, ...rest } = select;
    return {
      // Keep `id` (dedupe), `waitpointId` (cross-DB hydration) and `taskRunId` through a narrowed select;
      // dropping `taskRunId` would change an edge read's statement on the control-plane database.
      scalarArgs: {
        ...args,
        select: { ...rest, id: true, waitpointId: true, taskRunId: true },
      },
      waitpoint: waitpoint as SubProjection,
    };
  }
  if (include && "waitpoint" in include) {
    const { waitpoint, ...rest } = include;
    const restInclude = Object.keys(rest).length > 0 ? { include: rest } : {};
    const { include: _drop, ...base } = args;
    return {
      scalarArgs: { ...base, ...restInclude },
      waitpoint: waitpoint as SubProjection,
    };
  }
  // No edge relation requested: pass the args through unchanged (byte-identical scalar path).
  return { scalarArgs: args, waitpoint: undefined };
}

// Apply an edge relation sub-projection to a hydrated row so only requested fields remain (mirrors
// PostgresRunStore.applyProjection; a `true`/undefined projection returns the full row).
function applyEdgeProjection(
  row: Record<string, unknown> | null,
  projection: SubProjection
): Record<string, unknown> | null {
  if (!row || projection === true || projection === undefined || !projection.select) {
    return row;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(projection.select)) {
    if (projection.select[k]) {
      out[k] = row[k];
    }
  }
  return out;
}

function uniqueStrings(values: unknown[]): string[] {
  const set = new Set<string>();
  for (const v of values) {
    if (typeof v === "string") set.add(v);
  }
  return [...set];
}

// Fields the in-memory merge needs in every row: `id` (membership/dedupe) plus each scalar
// `orderBy` field (the merge re-sorts in memory, so the field must be present in the row —
// Prisma would otherwise sort it in the DB without projecting it).
function requiredProjectionFields(args: FindRunsArgs): string[] {
  const fields = new Set<string>(["id"]);
  if (args.orderBy) {
    for (const clause of Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy]) {
      for (const [field, dir] of Object.entries(clause)) {
        if (dir === "asc" || dir === "desc") fields.add(field);
      }
    }
  }
  return [...fields];
}

// Guarantee the required fields are projected, returning the ones we ADDED so finalizeRows
// can strip them back out (the caller didn't ask for them).
function ensureProjected(args: FindRunsArgs): { args: FindRunsArgs; addedFields: string[] } {
  if (args.include || !args.select) return { args, addedFields: [] };
  const select = args.select as Record<string, unknown>;
  const nextSelect = { ...select };
  const added: string[] = [];
  for (const field of requiredProjectionFields(args)) {
    if (!select[field]) {
      nextSelect[field] = true;
      added.push(field);
    }
  }
  return added.length === 0
    ? { args, addedFields: [] }
    : { args: { ...args, select: nextSelect }, addedFields: added };
}

// Each store must return enough rows for the post-merge `orderBy`/`take`/`skip` to be
// re-imposed globally: drop `skip` and widen `take` to `skip + take` per store.
function widenForMerge(args: FindRunsArgs): FindRunsArgs {
  if (args.take == null && !args.skip) return args;
  const { skip, take, ...rest } = args;
  return { ...rest, take: take == null ? undefined : (skip ?? 0) + take };
}

function finalizeRows(
  rows: Array<Record<string, unknown>>,
  args: FindRunsArgs,
  addedFields: string[]
): unknown[] {
  let out = args.orderBy ? sortByOrderBy(rows, args.orderBy) : rows;
  const skip = args.skip ?? 0;
  if (skip > 0 || args.take != null) {
    out = out.slice(skip, args.take != null ? skip + args.take : undefined);
  }
  if (addedFields.length === 0) return out;
  return out.map((row) => {
    const copy = { ...row };
    for (const field of addedFields) delete copy[field];
    return copy;
  });
}

function sortByOrderBy(
  rows: Array<Record<string, unknown>>,
  orderBy: NonNullable<FindRunsArgs["orderBy"]>
): Array<Record<string, unknown>> {
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  const specs: Array<{ field: string; dir: "asc" | "desc" }> = [];
  for (const clause of clauses) {
    for (const [field, dir] of Object.entries(clause)) {
      // Scalar fields only; relation/_count orderBy carries an object value and can't be
      // re-sorted in memory — left to the per-store order.
      if (dir === "asc" || dir === "desc") specs.push({ field, dir });
    }
  }
  if (specs.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const { field, dir } of specs) {
      const cmp = compareValues(a[field], b[field]);
      if (cmp !== 0) return dir === "asc" ? cmp : -cmp;
    }
    return 0;
  });
}

// Scalar comparator matching Postgres byte/C-collation order for the ASCII id/friendlyId
// columns and natural order for Date/number/bigint. Nulls sort first.
function compareValues(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
  const as = String(a);
  const bs = String(b);
  return as < bs ? -1 : as > bs ? 1 : 0;
}
