/**
 * The active run store against its counterpart, the run-ops Postgres store, row by row.
 *
 * `DIFFERENTIAL_CASES` is one table. Each row is one test: it runs `run` once against the
 * counterpart (`PostgresRunStore` with the dedicated schema, on its own run-ops database) and once
 * against the active run store (on a local cluster), with one fresh run id of a run born in MemoryDB
 * shared by both, and asserts that the two outcomes are equal after `normalizeDifferentialOutcome`.
 *
 * Adding a row: give it a `name`, the behaviour `group` it belongs to, and a `run` that calls the
 * store it is given and returns what the comparison should cover (the operation's answer, or an
 * object of several answers, such as a write's answer and a read after it). Only the store's
 * interface may be used; the row never reaches into either store's storage.
 *
 * A row must complete on both stores. A row whose answer is an error (a read that throws for a
 * missing run) sets `throws: true`, and must then throw on both. Two errors are equal answers only
 * in such a row: in any other, an error that escapes `run` fails the test, however the two compare.
 *
 * What is normalised:
 * - an error that escapes `run` becomes `{ error, code }`: `error` is "PrismaClientKnownRequestError"
 *   when it is an instance of the control-plane Prisma class and "other" otherwise, `code` its code
 *   or undefined;
 * - every `updatedAt`, and every `createdAt`, that is a `Date` within 60 seconds of the test's clock
 *   becomes "<updatedAt>" or "<createdAt>". A create default and the time a write stamps differ
 *   between the stores by nature. A row whose input sets `createdAt` sets a time far from the clock,
 *   so it is compared as given.
 * Nothing else is normalised. A later row may add a normalisation the project allows (ids,
 * timestamps, corrected error statuses) and changes neither the case type nor the rules above.
 *
 * Where the two stores refuse with error classes that differ by nature (a value Postgres refuses at
 * the database, which the active run store refuses before any command), the row catches the error
 * itself and returns `{ refused: boolean, held: boolean }`: whether the call was refused, and whether
 * the store holds the run afterwards. A read the active run store does not serve must be refused
 * with `ActiveRunStoreUnsupportedError`; any other error from it escapes the row.
 */
import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  heteroRunOpsPostgresTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Prisma, type TaskRunStatus } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { PostgresRunStore } from "../PostgresRunStore.js";
import {
  buildActiveRunCompletionInput,
  buildActiveRunCreateInput,
  buildActiveRunDelayedInput,
  buildActiveRunExpireInput,
  buildActiveRunFailedInput,
  buildActiveRunLockInput,
  buildActiveRunRescheduleSnapshot,
  buildActiveRunSnapshotInput,
  generation3RunId,
  minimalCreateRunData,
} from "../testFixtures/activeRunFixtures.js";
import type { CreateRunData, LockRunData, RunStore } from "../types.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";

type DifferentialCase = {
  name: string;
  /** The behaviour group (Create, Reads by id, ...) the row belongs to. */
  group: string;
  run: (store: RunStore, runId: string) => Promise<unknown>;
  /** The row's answer is an error: `run` must throw on both stores. */
  throws?: true;
};

function errorOutcome(error: unknown) {
  return {
    error:
      error instanceof Prisma.PrismaClientKnownRequestError
        ? "PrismaClientKnownRequestError"
        : "other",
    code: (error as { code?: unknown } | null)?.code,
  };
}

async function outcomeOf(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return await call();
  } catch (error) {
    return errorOutcome(error);
  }
}

// The outcome of a row's `run`, and whether it threw.
async function settledRun(
  call: () => Promise<unknown>
): Promise<{ threw: boolean; outcome: unknown }> {
  try {
    return { threw: false, outcome: await call() };
  } catch (error) {
    return { threw: true, outcome: errorOutcome(error) };
  }
}

const NOW_WINDOW_MS = 60_000;

function normalizeDifferentialOutcome(value: unknown, clock: number): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeDifferentialOutcome(item, clock));
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const stamped =
      (key === "updatedAt" || key === "createdAt") &&
      item instanceof Date &&
      Math.abs(item.getTime() - clock) <= NOW_WINDOW_MS;
    result[key] = stamped ? `<${key}>` : normalizeDifferentialOutcome(item, clock);
  }
  return result;
}

// A refusal whose error class differs by nature between the stores.
async function refusalOutcome(store: RunStore, runId: string, call: () => Promise<unknown>) {
  const refused = await call().then(
    () => false,
    () => true
  );
  const held = (await store.findRun({ id: runId })) !== null;
  return { refused, held };
}

// A read refusal. Postgres rejects the shape with an error of its own. The active run store must
// reject it with `ActiveRunStoreUnsupportedError`: any other error escapes the row and fails it.
async function readRefusalOutcome(store: RunStore, runId: string, call: () => Promise<unknown>) {
  const refused = await call().then(
    () => false,
    (error: unknown) => {
      if (store instanceof ActiveRunStore && !(error instanceof ActiveRunStoreUnsupportedError)) {
        throw error;
      }
      return true;
    }
  );
  const held = (await store.findRun({ id: runId })) !== null;
  return { refused, held };
}

const created = (store: RunStore, runId: string) =>
  store.createRun(buildActiveRunCreateInput(runId));

// A read after a create of the run with every supported field.
function readCase(name: string, read: (store: RunStore, runId: string) => Promise<unknown>) {
  return {
    name,
    group: "Reads by id",
    run: async (store: RunStore, runId: string) => {
      await created(store, runId);
      return read(store, runId);
    },
  };
}

function refusedCreateCase(name: string, data: Partial<CreateRunData>): DifferentialCase {
  return {
    name,
    group: "Create",
    run: (store, runId) =>
      refusalOutcome(store, runId, () =>
        store.createRun(buildActiveRunCreateInput(runId, { data }))
      ),
  };
}

const ID_CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

// The run id with its first character replaced by the n-th character (from 1) of ID_CHARACTERS
// that differs from its own: both stores get the same ids, and the shape stays a generation 3 id.
function relatedRunId(runId: string, n: number): string {
  const others = [...ID_CHARACTERS].filter((character) => character !== runId[0]);
  return `${others[n - 1]}${runId.slice(1)}`;
}

// Creates the n-th run related to the row's run, in the row's tenant unless `data` names another.
// `data` may set columns the create does not type (completedAt, startedAt, output).
async function relatedRun(
  store: RunStore,
  runId: string,
  n: number,
  data: Record<string, unknown> = {}
): Promise<string> {
  const id = relatedRunId(runId, n);
  const tenant = {
    runtimeEnvironmentId: `env_${runId}`,
    projectId: `proj_${runId}`,
    organizationId: `org_${runId}`,
  };
  await store.createRun(
    buildActiveRunCreateInput(id, { data: { ...tenant, ...data } as Partial<CreateRunData> })
  );
  return id;
}

// Postgres defines no order without `orderBy`: such a row compares its rows sorted by id.
function sortedById<T>(rows: T[]): T[] {
  const idOf = (row: T) => String((row as { id?: unknown }).id);
  return [...rows].sort((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
}

function entriesByKey(map: Map<string, unknown>): Array<[string, unknown]> {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const at = (iso: string) => new Date(`2026-03-01T${iso}Z`);
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

const FINAL_RUN_STATUSES = [
  "CANCELED",
  "INTERRUPTED",
  "COMPLETED_SUCCESSFULLY",
  "COMPLETED_WITH_ERRORS",
  "SYSTEM_FAILURE",
  "CRASHED",
  "EXPIRED",
  "TIMED_OUT",
] as const;

// The projections of the callers' reads that name a root's relations, copied from each caller.
const COMMON_RUN_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  taskIdentifier: true,
  createdAt: true,
  startedAt: true,
  updatedAt: true,
  completedAt: true,
  expiredAt: true,
  delayUntil: true,
  metadata: true,
  metadataType: true,
  ttl: true,
  costInCents: true,
  baseCostInCents: true,
  usageDurationMs: true,
  idempotencyKey: true,
  idempotencyKeyOptions: true,
  isTest: true,
  depth: true,
  scheduleId: true,
  workerQueue: true,
  region: true,
  lockedToVersionId: true,
  resumeParentOnCompletion: true,
  batch: { select: { id: true, friendlyId: true } },
  runTags: true,
} as const;

const API_RETRIEVE_RUN_SELECT = {
  ...COMMON_RUN_SELECT,
  traceId: true,
  priorityMs: true,
  concurrencyKey: true,
  payload: true,
  payloadType: true,
  output: true,
  outputType: true,
  error: true,
  attempts: { select: { id: true } },
  attemptNumber: true,
  engine: true,
  taskEventStore: true,
  parentTaskRun: { select: COMMON_RUN_SELECT },
  rootTaskRun: { select: COMMON_RUN_SELECT },
  childRuns: { select: COMMON_RUN_SELECT },
} as const;

const SPAN_PRESENTER_SELECT = {
  id: true,
  runtimeEnvironmentId: true,
  lockedById: true,
  lockedToVersionId: true,
  spanId: true,
  traceId: true,
  traceContext: true,
  number: true,
  taskIdentifier: true,
  friendlyId: true,
  isTest: true,
  maxDurationInSeconds: true,
  taskEventStore: true,
  runTags: true,
  machinePreset: true,
  engine: true,
  workerQueue: true,
  region: true,
  error: true,
  output: true,
  outputType: true,
  status: true,
  statusReason: true,
  startedAt: true,
  executedAt: true,
  createdAt: true,
  queueTimestamp: true,
  updatedAt: true,
  queuedAt: true,
  completedAt: true,
  logsDeletedAt: true,
  idempotencyKey: true,
  idempotencyKeyExpiresAt: true,
  idempotencyKeyOptions: true,
  debounce: true,
  delayUntil: true,
  ttl: true,
  expiredAt: true,
  queue: true,
  concurrencyKey: true,
  gates: true,
  scheduleId: true,
  baseCostInCents: true,
  costInCents: true,
  usageDurationMs: true,
  payload: true,
  payloadType: true,
  metadata: true,
  metadataType: true,
  annotations: true,
  maxAttempts: true,
  rootTaskRun: {
    select: { taskIdentifier: true, friendlyId: true, spanId: true, createdAt: true },
  },
  parentTaskRun: { select: { taskIdentifier: true, friendlyId: true, spanId: true } },
  batch: { select: { friendlyId: true } },
  replayedFromTaskRunFriendlyId: true,
  attempts: {
    take: 1,
    orderBy: { createdAt: "desc" },
    select: { number: true, status: true, createdAt: true, friendlyId: true },
  },
} as const;

const RUN_PRESENTER_SELECT = {
  projectId: true,
  id: true,
  createdAt: true,
  taskEventStore: true,
  taskIdentifier: true,
  number: true,
  traceId: true,
  spanId: true,
  parentSpanId: true,
  friendlyId: true,
  status: true,
  startedAt: true,
  queueTimestamp: true,
  scheduleId: true,
  completedAt: true,
  updatedAt: true,
  logsDeletedAt: true,
  annotations: true,
  taskVersion: true,
  rootTaskRun: { select: { friendlyId: true, spanId: true } },
  parentTaskRun: { select: { friendlyId: true, spanId: true } },
  runtimeEnvironmentId: true,
} as const;

const UPDATE_METADATA_SELECT = {
  id: true,
  friendlyId: true,
  batchId: true,
  runTags: true,
  completedAt: true,
  status: true,
  metadata: true,
  metadataType: true,
  metadataVersion: true,
  parentTaskRun: {
    select: { id: true, friendlyId: true, runtimeEnvironmentId: true, status: true },
  },
  rootTaskRun: {
    select: { id: true, friendlyId: true, runtimeEnvironmentId: true, status: true },
  },
} as const;

const TARGET_STREAM_SELECT = {
  id: true,
  friendlyId: true,
  streamBasinName: true,
  runtimeEnvironmentId: true,
  parentTaskRun: {
    select: { friendlyId: true, streamBasinName: true, runtimeEnvironmentId: true },
  },
  rootTaskRun: {
    select: { friendlyId: true, streamBasinName: true, runtimeEnvironmentId: true },
  },
} as const;

const APPEND_STREAM_SELECT = {
  id: true,
  friendlyId: true,
  runtimeEnvironmentId: true,
  parentTaskRun: { select: { friendlyId: true, runtimeEnvironmentId: true } },
  rootTaskRun: { select: { friendlyId: true, runtimeEnvironmentId: true } },
} as const;

const STREAM_SELECT = {
  id: true,
  friendlyId: true,
  taskIdentifier: true,
  runTags: true,
  realtimeStreamsVersion: true,
  streamBasinName: true,
  batch: { select: { friendlyId: true } },
} as const;

const PACKETS_SELECT = {
  friendlyId: true,
  taskIdentifier: true,
  runTags: true,
  payload: true,
  payloadType: true,
  output: true,
  outputType: true,
  batch: { select: { friendlyId: true } },
} as const;

const RUN_INSPECTOR_SELECT = {
  id: true,
  traceId: true,
  number: true,
  taskIdentifier: true,
  friendlyId: true,
  isTest: true,
  runTags: true,
  machinePreset: true,
  runtimeEnvironmentId: true,
  projectId: true,
  lockedById: true,
  lockedToVersionId: true,
  status: true,
  startedAt: true,
  createdAt: true,
  updatedAt: true,
  queuedAt: true,
  completedAt: true,
  logsDeletedAt: true,
  idempotencyKey: true,
  delayUntil: true,
  ttl: true,
  expiredAt: true,
  queue: true,
  concurrencyKey: true,
  scheduleId: true,
  baseCostInCents: true,
  costInCents: true,
  usageDurationMs: true,
  payload: true,
  payloadType: true,
  metadata: true,
  metadataType: true,
  maxAttempts: true,
  parentTaskRun: { select: { friendlyId: true } },
  rootTaskRun: { select: { friendlyId: true } },
} as const;

const BATCH_MEMBER_RUN_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  taskIdentifier: true,
  output: true,
  outputType: true,
  error: true,
  attempts: {
    select: { status: true, output: true, outputType: true, error: true },
    orderBy: { createdAt: "desc" },
  },
} as const;

// The stated differences of a snapshot: the stamp is removed from its metadata (a metadata left
// empty is null), a null completedWaitpointOrder is [], and a write's return drops lastHeartbeatAt.
function snapshotOutcome(snapshot: unknown, { write = false } = {}): unknown {
  if (snapshot === null || typeof snapshot !== "object") return snapshot;
  const { metadata, completedWaitpointOrder, lastHeartbeatAt, ...rest } = snapshot as Record<
    string,
    unknown
  >;
  let unstamped = metadata;
  if (metadata !== null && typeof metadata === "object") {
    const { snapshotStore: _stamp, ...others } = metadata as Record<string, unknown>;
    unstamped = Object.keys(others).length === 0 ? null : others;
  }
  return {
    ...rest,
    metadata: unstamped,
    completedWaitpointOrder: completedWaitpointOrder ?? [],
    ...(write ? {} : { lastHeartbeatAt }),
  };
}

// Snapshot times far from the test's clock.
const snapshotAt = (seconds: number) => new Date(Date.UTC(2026, 2, 1, 12, 0, seconds));

const createdWithBirth = (store: RunStore, runId: string, data: Partial<CreateRunData> = {}) =>
  store.createRun(
    buildActiveRunCreateInput(runId, {
      data,
      snapshot: { id: `birth_${runId}`, createdAt: snapshotAt(0) },
    })
  );

// The n-th transition after the birth, each naming the one before it.
const transitionInput = (runId: string, n: number, extra: Record<string, unknown> = {}) =>
  buildActiveRunSnapshotInput(runId, {
    id: `t${n}_${runId}`,
    createdAt: snapshotAt(n),
    previousSnapshotId: n === 1 ? `birth_${runId}` : `t${n - 1}_${runId}`,
    ...extra,
  });

async function transitioned(store: RunStore, runId: string, count: number) {
  await createdWithBirth(store, runId);
  for (let n = 1; n <= count; n++) await store.createExecutionSnapshot(transitionInput(runId, n));
}

// Creates the row's run (n = 0) or its n-th related run with a span id of its own, `span_<its id>`,
// and the row's parent span id, `parent_<row's run id>`: the fixture's defaults are shared by every
// run of the file and would mix rows on the shared cluster.
async function entryRun(
  store: RunStore,
  runId: string,
  n: number,
  data: Record<string, unknown> = {}
): Promise<string> {
  const id = n === 0 ? runId : relatedRunId(runId, n);
  const entries = { spanId: `span_${id}`, parentSpanId: `parent_${runId}`, ...data };
  if (n > 0) return relatedRun(store, runId, n, entries);
  await store.createRun(
    buildActiveRunCreateInput(runId, { data: entries as Partial<CreateRunData> })
  );
  return runId;
}

function entryCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Reads by entry", run, ...options };
}

// The parent span reads' projections, copied from each caller.
const GET_SPAN_CHILDREN_SELECT = {
  friendlyId: true,
  taskIdentifier: true,
  spanId: true,
  createdAt: true,
  status: true,
} as const;
const SPANS_ROUTE_SELECT = {
  friendlyId: true,
  taskIdentifier: true,
  runTags: true,
  batchId: true,
  status: true,
  createdAt: true,
} as const;
const MCP_SPAN_SELECT = { friendlyId: true, taskIdentifier: true, status: true } as const;

// The row's run and two more with its parent span id, the second in another environment.
async function threeChildren(store: RunStore, runId: string) {
  await entryRun(store, runId, 0);
  await entryRun(store, runId, 1);
  await entryRun(store, runId, 2, { runtimeEnvironmentId: `env_other_${runId}` });
}

function snapshotCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Waiting and resuming", run };
}

function waitsCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Waiting and resuming", run };
}

const waitpointOf = (runId: string, n: number) => `wp${n}_${runId}`;

const blocked = (
  store: RunStore,
  runId: string,
  waitpointIds: string[],
  extra: { batchId?: string; batchIndex?: number } = {}
) =>
  store.blockRunWithWaitpointEdges({
    runId,
    waitpointIds,
    projectId: `proj_${runId}`,
    spanIdToComplete: `span_${runId}`,
    ...extra,
  });

// Edges without their generated `id`, by waitpoint, then batch index (none first), then run.
function edgesOutcome(rows: Array<Record<string, unknown>>): unknown[] {
  const rank = (row: Record<string, unknown>) =>
    `${row.waitpointId}|${row.batchIndex === null || row.batchIndex === undefined ? "" : row.batchIndex}|${row.taskRunId}`;
  return [...rows]
    .sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))
    .map(({ id: _id, ...rest }) => rest);
}

const readByRun = async (store: RunStore, runId: string) =>
  edgesOutcome(await store.findManyTaskRunWaitpoints({ where: { taskRunId: runId } }));

// A run and two related runs, each blocked on the row's first waitpoint.
async function threeBlocked(store: RunStore, runId: string) {
  await created(store, runId);
  const runIds = [runId, await relatedRun(store, runId, 1), await relatedRun(store, runId, 2)];
  for (const id of runIds) await blocked(store, id, [waitpointOf(runId, 1)]);
}

const UNMATCHED_EDGE_ID = "00000000-0000-4000-8000-000000000000";

function queueCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Queue and dequeue", run, ...options };
}

function unitCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Transaction unit", run, ...options };
}

// The lock after the birth.
const lockInput = (runId: string, extra: Partial<Omit<LockRunData, "snapshot">> = {}) =>
  buildActiveRunLockInput(runId, {
    snapshot: {
      id: `lock_${runId}`,
      createdAt: snapshotAt(1),
      previousSnapshotId: `birth_${runId}`,
    },
    ...extra,
  });

const MOVED = { select: { id: true, status: true }, workerQueue: "worker-queue-moved" };

function attemptCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Attempts", run, ...options };
}

function statusCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Status changes", run, ...options };
}

function markerCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Waiting and resuming", run, ...options };
}

function changeCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Metadata, tags and streams", run, ...options };
}

function membershipCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Cancellation", run, ...options };
}

function bornFinalCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Create", run };
}

// `UpdateMetadataService`'s write: a metadata set with the caller's `updatedAt`.
const metadataSet = (metadata: string | null = '{"a":1}') => ({
  metadata,
  ...(metadata !== null && { metadataType: "application/json" }),
  metadataVersion: { increment: 1 },
  updatedAt: snapshotAt(9),
});

const METADATA_READ = { select: { ...UPDATE_METADATA_SELECT, updatedAt: true } };

const versionOf = async (store: RunStore, runId: string) =>
  (await store.findRun({ id: runId }, { select: { metadataVersion: true } }))!.metadataVersion;

// Created, locked and completed.
async function completedRun(store: RunStore, runId: string, data: Partial<CreateRunData> = {}) {
  await lockedAfterBirth(store, runId, data);
  await store.completeAttemptSuccess(runId, completionInput(runId), { select: { id: true } });
}

const listRead = (store: RunStore, runId: string) =>
  store.findRun(
    { id: runId },
    { select: { runTags: true, realtimeStreams: true, bulkActionGroupIds: true, updatedAt: true } }
  );

// Each of the four writes, as a write of the run's own tenant.
const CHANGE_WRITES: Array<[string, (store: RunStore, runId: string) => Promise<unknown>]> = [
  ["updateMetadata", (store, runId) => store.updateMetadata(runId, metadataSet(), {})],
  [
    "updateMetadata with the version",
    // The create default, which no other write of the row changes.
    (store, runId) => store.updateMetadata(runId, metadataSet(), { expectedMetadataVersion: 1 }),
  ],
  [
    "pushTags",
    (store, runId) => store.pushTags(runId, ["t1"], { runtimeEnvironmentId: `env_${runId}` }),
  ],
  ["pushRealtimeStream", (store, runId) => store.pushRealtimeStream(runId, "stream-1")],
  [
    "recordBulkActionMembership",
    (store, runId) => store.recordBulkActionMembership(runId, "bulk_1"),
  ],
];

// Json numbers the counterpart rounds (17 significant digits) at three depths.
const JSON_NUMBERS = {
  ratio: 0.30000000000000004,
  list: [1.0000000000000002, { deep: 123456789.12345679 }],
};

// The largest finite numbers, at two depths. The counterpart reads back `null` for each, and does
// not refuse the write.
const JSON_NUMBER_EXTREMES = {
  max: Number.MAX_VALUE,
  list: [{ min: -Number.MAX_VALUE }],
};

// The engine's projections of these writes, copied from each call.
const START_ATTEMPT_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  executedAt: true,
  baseCostInCents: true,
  projectId: true,
  organizationId: true,
  friendlyId: true,
  lockedById: true,
  lockedQueueId: true,
  queue: true,
  attemptNumber: true,
  status: true,
  ttl: true,
  metadata: true,
  metadataType: true,
  machinePreset: true,
  payload: true,
  payloadType: true,
  runTags: true,
  isTest: true,
  replayedFromTaskRunFriendlyId: true,
  idempotencyKey: true,
  idempotencyKeyOptions: true,
  startedAt: true,
  maxAttempts: true,
  taskVersion: true,
  maxDurationInSeconds: true,
  usageDurationMs: true,
  costInCents: true,
  traceContext: true,
  priorityMs: true,
  batchId: true,
  realtimeStreamsVersion: true,
  runtimeEnvironmentId: true,
  parentTaskRunId: true,
  rootTaskRunId: true,
  workerQueue: true,
  region: true,
  taskEventStore: true,
} as const;

const RETRY_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  attemptNumber: true,
  spanId: true,
  queue: true,
  workerQueue: true,
  taskIdentifier: true,
  traceContext: true,
  baseCostInCents: true,
  runTags: true,
  batchId: true,
  createdAt: true,
  completedAt: true,
  updatedAt: true,
  taskEventStore: true,
  runtimeEnvironmentId: true,
} as const;

const COMPLETE_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  attemptNumber: true,
  spanId: true,
  updatedAt: true,
  associatedWaitpoint: { select: { id: true } },
  batchId: true,
  createdAt: true,
  completedAt: true,
  taskEventStore: true,
  parentTaskRunId: true,
  usageDurationMs: true,
  costInCents: true,
  runtimeEnvironmentId: true,
  projectId: true,
} as const;

const FAIL_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  attemptNumber: true,
  spanId: true,
  batchId: true,
  parentTaskRunId: true,
  updatedAt: true,
  usageDurationMs: true,
  costInCents: true,
  runtimeEnvironmentId: true,
  associatedWaitpoint: { select: { id: true } },
  taskEventStore: true,
  createdAt: true,
  completedAt: true,
} as const;

const RESUME_SELECT = {
  id: true,
  status: true,
  attemptNumber: true,
  organizationId: true,
  runtimeEnvironmentId: true,
  projectId: true,
  updatedAt: true,
  createdAt: true,
  runTags: true,
  batchId: true,
} as const;

// The engine's attempt-start data for a first attempt.
const FIRST_ATTEMPT = {
  attemptNumber: 1,
  executedAt: snapshotAt(2),
  isWarmStart: false,
  annotations: { triggerSource: "sdk", workerCell: "cell-b" },
};

async function lockedAfterBirth(store: RunStore, runId: string, data: Partial<CreateRunData> = {}) {
  await createdWithBirth(store, runId, data);
  await store.lockRunToWorker(runId, lockInput(runId));
}

const completionInput = (runId: string, extra: Record<string, unknown> = {}) =>
  buildActiveRunCompletionInput(runId, {
    snapshot: { id: `fin_${runId}`, createdAt: snapshotAt(3) },
    ...extra,
  });

const failure = (status: TaskRunStatus) => ({
  status,
  completedAt: snapshotAt(4),
  error: { type: "INTERNAL_ERROR" as const, code: "TASK_RUN_CRASHED" as const, message: "crashed" },
  usageDurationMs: 2_000,
  costInCents: 1.5,
});

// The statuses `runStatusFromError` returns.
const PERMANENT_FAILURE_STATUSES = [
  "COMPLETED_WITH_ERRORS",
  "CANCELED",
  "TIMED_OUT",
  "CRASHED",
  "SYSTEM_FAILURE",
] as const;

const MARKED_READ = { select: { annotations: true, updatedAt: true } };

function ttlCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "TTL expiry", run, ...options };
}

function pendingVersionCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Pending version", run, ...options };
}

// The `select`s of the engine's `RunAttemptSystem.cancelRun`, `TtlSystem.expireRun` and
// `DequeueSystem.#pendingVersion`, copied.
const CANCEL_RUN_SELECT = {
  id: true,
  friendlyId: true,
  status: true,
  attemptNumber: true,
  spanId: true,
  batchId: true,
  createdAt: true,
  completedAt: true,
  taskEventStore: true,
  parentTaskRunId: true,
  delayUntil: true,
  updatedAt: true,
  runtimeEnvironmentId: true,
  associatedWaitpoint: { select: { id: true } },
  childRuns: { select: { id: true } },
} as const;

const EXPIRE_RUN_SELECT = {
  id: true,
  runtimeEnvironmentId: true,
  spanId: true,
  ttl: true,
  updatedAt: true,
  associatedWaitpoint: { select: { id: true } },
  createdAt: true,
  completedAt: true,
  taskEventStore: true,
  parentTaskRunId: true,
  expiredAt: true,
  status: true,
} as const;

const PARK_SELECT = {
  id: true,
  runtimeEnvironmentId: true,
  status: true,
  attemptNumber: true,
  updatedAt: true,
  createdAt: true,
  runTags: true,
  batchId: true,
} as const;

const cancelInput = (extra: Record<string, unknown> = {}) => ({
  completedAt: snapshotAt(6),
  error: { type: "STRING_ERROR" as const, raw: "Canceled by user" },
  ...extra,
});

const expireInput = (runId: string) =>
  buildActiveRunExpireInput(runId, { id: `exp_${runId}`, createdAt: snapshotAt(5) });

const parkedExpireInput = (runId: string) => ({
  ...expireInput(runId),
  statusReason: "EXTERNAL_DEPLOYMENT_NOT_FOUND",
});

// Created with the birth entry and status PENDING: not parked.
const notParkedWithBirth = (store: RunStore, runId: string) =>
  store.createRun(
    buildActiveRunCreateInput(runId, {
      data: { status: "PENDING" },
      snapshot: { id: `birth_${runId}`, createdAt: snapshotAt(0) },
    })
  );

const latestOf = async (store: RunStore, runId: string) =>
  snapshotOutcome(await store.findLatestExecutionSnapshot(runId));

// The engine's promotion unit, with the QUEUED snapshot on the birth entry.
const promotionUnit = (store: RunStore, runId: string) =>
  store.runInTransaction(runId, async (unit, tx) => {
    const promoted = await unit.promotePendingVersionRuns(runId, { status: "PENDING" }, tx);
    if (promoted.count === 0) return false;
    await unit.findRunOrThrow({ id: runId }, tx);
    await unit.createExecutionSnapshot(
      transitionInput(runId, 1, {
        run: { id: runId, status: "PENDING" },
        snapshot: { executionStatus: "QUEUED", description: "Run was QUEUED" },
      }),
      tx
    );
    return true;
  });

// The marker on a run created with these annotations, then the run.
async function markedWith(store: RunStore, runId: string, annotations: unknown) {
  await store.createRun(
    buildActiveRunCreateInput(runId, { data: { annotations } as Partial<CreateRunData> })
  );
  const marked = await store.markRunWaitpointsOnStore(runId);
  return { marked, run: await store.findRun({ id: runId }, MARKED_READ) };
}

// One root run taken through every root write in the order a run meets them, each answer
// collected, then the runs that end by failure, expiry, a failed create, a promotion, a parked expiry
// and a cancel, each read back.
async function rootSequence(store: RunStore, runId: string) {
  const relocked = buildActiveRunLockInput(runId, {
    snapshot: {
      id: `relock_${runId}`,
      createdAt: snapshotAt(2),
      previousSnapshotId: `lock_${runId}`,
    },
  });
  const born = await createdWithBirth(store, runId);
  const locked = await store.lockRunToWorker(runId, lockInput(runId));
  const requeued = await store.requeueRun(runId, MOVED);
  const relockedRun = await store.lockRunToWorker(runId, relocked);
  const attemptStarted = await store.runInTransaction(runId, async (unit, tx) => {
    const run = await unit.startAttempt(runId, FIRST_ATTEMPT, { select: START_ATTEMPT_SELECT }, tx);
    const written = await unit.createExecutionSnapshot(
      buildActiveRunSnapshotInput(runId, {
        id: `exec_${runId}`,
        createdAt: snapshotAt(3),
        previousSnapshotId: `relock_${runId}`,
      }),
      tx
    );
    return { run, written: snapshotOutcome(written, { write: true }) };
  });
  const retried = await store.recordRetryOutcome(
    runId,
    { machinePreset: "large-1x", usageDurationMs: 3_000, costInCents: 2.25 },
    { select: RETRY_SELECT }
  );
  const secondAttempt = await store.startAttempt(
    runId,
    { attemptNumber: 2, isWarmStart: true },
    { select: START_ATTEMPT_SELECT }
  );
  const metadata = await store.updateMetadata(runId, metadataSet(), {});
  const metadataWithVersion = await store.updateMetadata(runId, metadataSet('{"b":2}'), {
    expectedMetadataVersion: await versionOf(store, runId),
  });
  const tagged = await store.pushTags(runId, ["t1", "t2"], {
    runtimeEnvironmentId: `env_${runId}`,
  });
  const streamed = await store.pushRealtimeStream(runId, "stream-1");
  const blockedOn = await blocked(store, runId, [waitpointOf(runId, 1), waitpointOf(runId, 2)]);
  const edges = await store.findManyTaskRunWaitpoints({ where: { taskRunId: runId } });
  const first = edges.find((edge) => edge.waitpointId === waitpointOf(runId, 1))!;
  const unblocked = await store.deleteManyTaskRunWaitpoints({
    where: { taskRunId: runId, id: { in: [first.id] } },
  });
  const marked = await store.markRunWaitpointsOnStore(runId);
  const suspended = await store.suspendForCheckpoint(runId, { include: {} });
  const resumed = await store.resumeFromCheckpoint(runId, { select: RESUME_SELECT });
  const completed = await store.completeAttemptSuccess(
    runId,
    buildActiveRunCompletionInput(runId, {
      snapshot: { id: `fin_${runId}`, createdAt: snapshotAt(4), attemptNumber: 2 },
    }),
    { select: COMPLETE_SELECT }
  );
  const memberAfter = await store.recordBulkActionMembership(runId, "bulk_1");
  const taggedAfter = await store.pushTags(runId, ["t3"], {
    runtimeEnvironmentId: `env_${runId}`,
  });
  const run = await store.findRun({ id: runId });

  const failedId = relatedRunId(runId, 1);
  await createdWithBirth(store, failedId);
  await store.lockRunToWorker(failedId, lockInput(failedId));
  const failed = await store.failRunPermanently(failedId, failure("CRASHED"), {
    select: FAIL_SELECT,
  });
  const failedRun = await store.findRun({ id: failedId });

  const expiredId = relatedRunId(runId, 2);
  await notParkedWithBirth(store, expiredId);
  const expired = await store.expireRun(expiredId, expireInput(expiredId), {
    select: EXPIRE_RUN_SELECT,
  });
  const expiredRun = await store.findRun({ id: expiredId });

  const bornFailedId = relatedRunId(runId, 3);
  const bornFailed = await store.createFailedRun(buildActiveRunFailedInput(bornFailedId));
  const bornFailedRun = await store.findRun({ id: bornFailedId });

  const promotedId = relatedRunId(runId, 4);
  await notParkedWithBirth(store, promotedId);
  const parkedToPromote = await store.parkPendingVersion(
    promotedId,
    { statusReason: "NO_DEPLOYMENT" },
    { select: PARK_SELECT }
  );
  const promoted = await store.promotePendingVersionRuns(promotedId, { status: "PENDING" });
  const promotedRun = await store.findRun({ id: promotedId });

  const parkedExpiredId = relatedRunId(runId, 5);
  await notParkedWithBirth(store, parkedExpiredId);
  const parkedToExpire = await store.parkPendingVersion(
    parkedExpiredId,
    { statusReason: "NO_DEPLOYMENT" },
    { select: PARK_SELECT }
  );
  const parkedExpired = await store.expireParkedRun(
    parkedExpiredId,
    parkedExpireInput(parkedExpiredId)
  );
  const parkedExpiredRun = await store.findRun({ id: parkedExpiredId });

  const cancelledId = relatedRunId(runId, 6);
  await created(store, cancelledId);
  const cancelled = await store.cancelRun(cancelledId, cancelInput(), {
    select: CANCEL_RUN_SELECT,
  });
  const cancelledRun = await store.findRun({ id: cancelledId });

  return {
    born,
    locked,
    requeued,
    relocked: relockedRun,
    attemptStarted,
    retried,
    secondAttempt,
    metadata,
    metadataWithVersion,
    tagged,
    streamed,
    blockedOn,
    unblocked,
    marked,
    suspended,
    resumed,
    completed,
    memberAfter,
    taggedAfter,
    run,
    failed,
    failedRun,
    expired,
    expiredRun,
    bornFailed,
    bornFailedRun,
    parkedToPromote,
    promoted,
    promotedRun,
    parkedToExpire,
    parkedExpired,
    parkedExpiredRun,
    cancelled,
    cancelledRun,
  };
}

function delayCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Delay and rescheduling", run, ...options };
}

function debounceCase(
  name: string,
  run: DifferentialCase["run"],
  options: Pick<DifferentialCase, "throws"> = {}
): DifferentialCase {
  return { name, group: "Debounce", run, ...options };
}

function keyCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Idempotency-key fields", run };
}

// A run delayed until `snapshotAt(30)`, with its `DELAYED` birth entry, and `data` over the create.
function delayedWithBirth(store: RunStore, runId: string, data: Partial<CreateRunData> = {}) {
  const input = buildActiveRunDelayedInput(runId, snapshotAt(30));
  return store.createRun({
    data: { ...input.data, ...data },
    snapshot: { ...input.snapshot, id: `birth_${runId}`, createdAt: snapshotAt(0) },
  });
}

// `DelayedRunSystem.rescheduleDelayedRun`'s snapshot, with a fixed id and time.
const rescheduleSnapshot = (runId: string, extra: Record<string, unknown> = {}) =>
  buildActiveRunRescheduleSnapshot(runId, {
    id: `resched_${runId}`,
    createdAt: snapshotAt(5),
    ...extra,
  });

const DEBOUNCE_DATA = {
  debounce: { key: "debounce_key", delay: "5s", createdAt: new Date("2026-03-01T11:59:00.000Z") },
};

// The idempotency-key fields of a keyed run, its key of its own: the counterpart's unique index on
// (environment, task, key) refuses a shared one.
const keyedData = (runId: string): Partial<CreateRunData> => ({
  idempotencyKey: `key_${runId}`,
  idempotencyKeyExpiresAt: new Date("2026-03-02T12:00:00.000Z"),
  idempotencyKeyOptions: { key: "user-key", scope: "global" },
});

const KEY_READ = {
  select: { idempotencyKey: true, idempotencyKeyExpiresAt: true, idempotencyKeyOptions: true },
};

const keyRead = (store: RunStore, runId: string) => store.findRun({ id: runId }, KEY_READ);

function spawnedCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Parent and child", run };
}

function batchCase(name: string, run: DifferentialCase["run"]): DifferentialCase {
  return { name, group: "Batch membership", run };
}

const childData = (parent: string, root: string, depth: number) => ({
  parentTaskRunId: parent,
  rootTaskRunId: root,
  depth,
});

// The row's run as a root: depth 0.
const createdRoot = (store: RunStore, runId: string) =>
  store.createRun(buildActiveRunCreateInput(runId, { data: { depth: 0 } }));

// The family: the root (the row's run), its child and the child's child, created in that order; the
// run-ops `TaskRun` has a foreign key on the parent and the root.
async function familyOf(store: RunStore, runId: string) {
  await createdRoot(store, runId);
  const child = await relatedRun(store, runId, 1, childData(runId, runId, 1));
  const grandchild = await relatedRun(store, runId, 2, childData(child, runId, 2));
  return { child, grandchild };
}

// Postgres defines no order on `childRuns`: a row compares them sorted by id.
function withSortedChildren(row: unknown): unknown {
  const childRuns = (row as { childRuns?: unknown } | null)?.childRuns;
  return Array.isArray(childRuns) ? { ...(row as object), childRuns: sortedById(childRuns) } : row;
}

// A born-final child or batch member in the row's tenant.
const createdFailed = (store: RunStore, runId: string, id: string, data: object) =>
  store.createFailedRun(
    buildActiveRunFailedInput(id, {
      data: {
        runtimeEnvironmentId: `env_${runId}`,
        projectId: `proj_${runId}`,
        organizationId: `org_${runId}`,
        ...data,
      },
    })
  );

// The batch record, which this store does not hold (the batches project's): the run-ops `TaskRun`
// has a foreign key on `batchId`.
async function createdBatch(store: RunStore, runId: string, batchId: string) {
  try {
    await store.createBatchTaskRun({
      id: batchId,
      friendlyId: batchId,
      runtimeEnvironmentId: `env_${runId}`,
      status: "PENDING",
      runCount: 2,
      expectedCount: 2,
      batchVersion: "runengine:v2",
      sealed: false,
    });
  } catch (error) {
    if (!(error instanceof ActiveRunStoreUnsupportedError)) throw error;
  }
}

// The read of the engine's `BatchSystem.#tryCompleteBatch`, copied.
const batchCompletionRead = (runId: string, batchId: string) => ({
  select: { id: true, status: true },
  where: { batchId, runtimeEnvironmentId: `env_${runId}` },
});

const DIFFERENTIAL_CASES: DifferentialCase[] = [
  {
    name: "createRun with every supported field, read back by id",
    group: "Create",
    run: async (store, runId) => ({
      created: await created(store, runId),
      read: await store.findRun({ id: runId }),
    }),
  },
  {
    name: "createRun with the create defaults, read back by id",
    group: "Create",
    run: async (store, runId) => ({
      created: await store.createRun({
        data: { ...minimalCreateRunData(runId), friendlyId: `run_${runId}` },
        snapshot: buildActiveRunCreateInput(runId).snapshot,
      }),
      read: await store.findRun({ id: runId }),
    }),
  },
  {
    name: "createRun with a held run id",
    group: "Create",
    run: async (store, runId) => {
      const first = await created(store, runId);
      const second = await outcomeOf(() =>
        store.createRun(buildActiveRunCreateInput(runId, { data: { payload: '{"second":1}' } }))
      );
      const read = await store.findRun({ id: runId });
      const { associatedWaitpoint, ...firstRow } = first;
      return { second, read, readEqualsFirst: JSON.stringify(read) === JSON.stringify(firstRow) };
    },
  },
  refusedCreateCase("createRun with U+0000 in payload", { payload: "a\u0000b" }),
  refusedCreateCase("createRun with U+0000 in a context string", { context: { note: "a\u0000b" } }),
  refusedCreateCase("createRun with maxDurationInSeconds 2147483648", {
    maxDurationInSeconds: 2_147_483_648,
  }),
  refusedCreateCase("createRun with createdAt NaN", { createdAt: new Date(NaN) }),
  readCase("findRun by id", (store, runId) => store.findRun({ id: runId })),
  readCase("findRun by public id", (store, runId) => store.findRun({ friendlyId: `run_${runId}` })),
  readCase("findRun by id equals", (store, runId) => store.findRun({ id: { equals: runId } })),
  readCase("findRun by public id equals", (store, runId) =>
    store.findRun({ friendlyId: { equals: `run_${runId}` } })
  ),
  readCase("findRun by a public id without its prefix", (store, runId) =>
    store.findRun({ friendlyId: runId })
  ),
  readCase("findRun with a select of three columns", (store, runId) =>
    store.findRun({ id: runId }, { select: { status: true, taskIdentifier: true, payload: true } })
  ),
  readCase("findRun with include associatedWaitpoint", (store, runId) =>
    store.findRun({ id: runId }, { include: { associatedWaitpoint: true } })
  ),
  readCase("findRun with a matching runtimeEnvironmentId", (store, runId) =>
    store.findRun({ id: runId, runtimeEnvironmentId: `env_${runId}` })
  ),
  readCase("findRun with a non-matching runtimeEnvironmentId", (store, runId) =>
    store.findRun({ id: runId, runtimeEnvironmentId: "env_other" })
  ),
  readCase("findRun with a matching status in", (store, runId) =>
    store.findRun({ id: runId, status: { in: ["PENDING", "PENDING_VERSION"] } })
  ),
  readCase("findRun with a non-matching status in", (store, runId) =>
    store.findRun({ id: runId, status: { in: ["EXECUTING", "COMPLETED_SUCCESSFULLY"] } })
  ),
  {
    // Postgres compares a DateTime at microseconds and the column holds milliseconds.
    name: "findRun with a DateTime equals string carrying microseconds",
    group: "Reads by id",
    run: async (store, runId) => {
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          data: { queuedAt: new Date("2026-03-01T10:00:00.108Z") },
        })
      );
      const microsecondPast = await store.findRun(
        { id: runId, queuedAt: { equals: "2026-03-01T10:00:00.108123Z" } },
        { select: { id: true } }
      );
      const zeroMicroseconds = await store.findRun(
        { id: runId, queuedAt: { equals: "2026-03-01T10:00:00.108000Z" } },
        { select: { id: true } }
      );
      return {
        microsecondPastFound: microsecondPast !== null,
        zeroMicrosecondsFound: zeroMicroseconds !== null,
      };
    },
  },
  readCase("findRunOnPrimary by id", (store, runId) => store.findRunOnPrimary({ id: runId })),
  readCase("findRunOrThrow for the run", (store, runId) => store.findRunOrThrow({ id: runId })),
  {
    name: "findRunOrThrow for an unknown id",
    group: "Reads by id",
    run: (store, runId) => store.findRunOrThrow({ id: runId }),
    throws: true,
  },
  {
    name: "findRun for an unknown id",
    group: "Reads by id",
    run: (store, runId) => store.findRun({ id: runId }),
  },
  readCase("findRun with a select naming runtimeEnvironment", (store, runId) =>
    readRefusalOutcome(store, runId, () =>
      store.findRun({ id: runId }, { select: { id: true, runtimeEnvironment: true } })
    )
  ),
  readCase("findRuns by id", (store, runId) => store.findRuns({ where: { id: runId } })),
  readCase("findRuns by id equals", (store, runId) =>
    store.findRuns({ where: { id: { equals: runId } } })
  ),
  readCase("findRuns by id in, two held runs and an unknown id", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    const unknown = relatedRunId(runId, 2);
    return sortedById(await store.findRuns({ where: { id: { in: [runId, second, unknown] } } }));
  }),
  readCase("findRuns by id in with a duplicate id", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return sortedById(await store.findRuns({ where: { id: { in: [runId, runId, second] } } }));
  }),
  readCase("findRuns by id in an empty list", (store) =>
    store.findRuns({ where: { id: { in: [] } } })
  ),
  ...(["matching", "not matching"] as const).map((environment) =>
    readCase(
      `findRuns by public id in with the environment ${environment}`,
      async (store, runId) => {
        const second = await relatedRun(store, runId, 1);
        const unprefixed = await relatedRun(store, runId, 2);
        const unknown = relatedRunId(runId, 3);
        const friendlyIds = [`run_${runId}`, `run_${second}`, unprefixed, `run_${unknown}`];
        return sortedById(
          await store.findRuns({
            where: {
              friendlyId: { in: friendlyIds },
              runtimeEnvironmentId: environment === "matching" ? `env_${runId}` : "env_other",
            },
            select: { friendlyId: true },
          })
        );
      }
    )
  ),
  readCase("findRuns by id in with a select that omits id", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return sortedById(
      await store.findRuns({
        where: { id: { in: [runId, second] } },
        select: { friendlyId: true },
        take: 5,
      })
    );
  }),
  readCase("findRuns by id in with a select that names id", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return sortedById(
      await store.findRuns({
        where: { id: { in: [runId, second] } },
        select: { id: true, friendlyId: true, status: true },
      })
    );
  }),
  readCase("findRuns by id in and public id in naming one of the two", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return store.findRuns({
      where: { id: { in: [runId, second] }, friendlyId: { in: [`run_${second}`] } },
    });
  }),
  readCase("findRuns by id in with the environment", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    const elsewhere = await relatedRun(store, runId, 2, {
      runtimeEnvironmentId: `env_other_${runId}`,
    });
    return sortedById(
      await store.findRuns({
        where: { id: { in: [runId, second, elsewhere] }, runtimeEnvironmentId: `env_${runId}` },
        select: {
          id: true,
          engine: true,
          friendlyId: true,
          status: true,
          createdAt: true,
          completedAt: true,
          taskEventStore: true,
        },
      })
    );
  }),
  readCase(
    "findRuns by id in with the project, environment and organisation",
    async (store, runId) => {
      const second = await relatedRun(store, runId, 1);
      const otherOrganization = await relatedRun(store, runId, 2, {
        organizationId: `org_other_${runId}`,
      });
      return sortedById(
        await store.findRuns({
          where: {
            id: { in: [runId, second, otherOrganization] },
            runtimeEnvironmentId: `env_${runId}`,
            projectId: `proj_${runId}`,
            organizationId: `org_${runId}`,
          },
          select: { id: true, friendlyId: true },
        })
      );
    }
  ),
  readCase("findRuns by id in with payload types, newest first", async (store, runId) => {
    const json = await relatedRun(store, runId, 1, {
      payloadType: "application/json",
      createdAt: at("10:00:01.000"),
    });
    const stored = await relatedRun(store, runId, 2, {
      payloadType: "application/store",
      createdAt: at("10:00:02.000"),
    });
    return store.findRuns({
      where: {
        id: { in: [runId, json, stored] },
        payloadType: { in: ["application/json", "application/super+json"] },
      },
      select: {
        id: true,
        queue: true,
        friendlyId: true,
        taskIdentifier: true,
        createdAt: true,
        status: true,
        payload: true,
        payloadType: true,
        seedMetadata: true,
        seedMetadataType: true,
        runtimeEnvironmentId: true,
        concurrencyKey: true,
        maxAttempts: true,
        maxDurationInSeconds: true,
        machinePreset: true,
        ttl: true,
        runTags: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }),
  readCase("findRuns by id in with the final statuses", async (store, runId) => {
    const finished = await relatedRun(store, runId, 1, {
      status: "COMPLETED_SUCCESSFULLY",
      completedAt: at("10:30:00.000"),
    });
    return sortedById(
      await store.findRuns({
        where: { id: { in: [runId, finished] }, status: { in: [...FINAL_RUN_STATUSES] } },
      })
    );
  }),
  readCase("findRuns by id in waiting for a version, oldest first", async (store, runId) => {
    const older = await relatedRun(store, runId, 1, { createdAt: at("09:00:00.000") });
    const newer = await relatedRun(store, runId, 2, { createdAt: at("11:00:00.000") });
    const pending = await relatedRun(store, runId, 3, {
      status: "PENDING",
      createdAt: at("08:00:00.000"),
    });
    return store.findRuns({
      where: { id: { in: [runId, older, newer, pending] }, status: "PENDING_VERSION" },
      orderBy: { createdAt: "asc" },
    });
  }),
  readCase("findRuns by id in as the concurrency sweeper reads", async (store, runId) => {
    const anHourAgo = await relatedRun(store, runId, 1, {
      status: "COMPLETED_SUCCESSFULLY",
      completedAt: minutesAgo(60),
    });
    const aMinuteAgo = await relatedRun(store, runId, 2, {
      status: "COMPLETED_SUCCESSFULLY",
      completedAt: minutesAgo(1),
    });
    return sortedById(
      await store.findRuns({
        where: {
          id: { in: [runId, anHourAgo, aMinuteAgo] },
          completedAt: { lte: minutesAgo(10) },
          organizationId: { not: null },
          status: { in: [...FINAL_RUN_STATUSES] },
        },
        select: { id: true, status: true, organizationId: true },
      })
    );
  }),
  readCase("findRuns by id in as the TTL sweep reads", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return sortedById(
      await store.findRuns({
        where: { id: { in: [runId, second] } },
        select: {
          id: true,
          spanId: true,
          status: true,
          lockedAt: true,
          ttl: true,
          taskEventStore: true,
          createdAt: true,
          associatedWaitpoint: { select: { id: true } },
          organizationId: true,
          projectId: true,
          runtimeEnvironmentId: true,
        },
      })
    );
  }),
  readCase("findRuns by id in ordered by two keys, skipped and taken", async (store, runId) => {
    const tiedA = await relatedRun(store, runId, 1, { createdAt: at("10:00:05.000") });
    const tiedB = await relatedRun(store, runId, 2, { createdAt: at("10:00:05.000") });
    const oldest = await relatedRun(store, runId, 3, { createdAt: at("09:00:00.000") });
    return store.findRuns({
      where: { id: { in: [runId, tiedA, tiedB, oldest] } },
      orderBy: [{ createdAt: "asc" }, { id: "desc" }],
      skip: 1,
      take: 2,
    });
  }),
  readCase("findRuns by id in ordered by a column holding null", async (store, runId) => {
    const early = await relatedRun(store, runId, 1, { startedAt: at("10:00:10.000") });
    const late = await relatedRun(store, runId, 2, { startedAt: at("10:00:20.000") });
    const where = { id: { in: [runId, early, late] } };
    return {
      ascending: await store.findRuns({ where, orderBy: { startedAt: "asc" } }),
      descending: await store.findRuns({ where, orderBy: { startedAt: "desc" } }),
    };
  }),
  // The select names neither the column the rows are ordered by nor the relation's id column.
  readCase("findRuns by id in ordered by a column its select omits", async (store, runId) => {
    const older = await relatedRun(store, runId, 1, { createdAt: at("09:00:00.000") });
    const newer = await relatedRun(store, runId, 2, { createdAt: at("11:00:00.000") });
    return store.findRuns({
      where: { id: { in: [runId, older, newer] } },
      select: { status: true, parentTaskRun: { select: { id: true } } },
      orderBy: { createdAt: "desc" },
    });
  }),
  readCase("findRuns by id in taking two with no order", async (store, runId) => {
    const ids = [runId, await relatedRun(store, runId, 1), await relatedRun(store, runId, 2)];
    const rows = await store.findRuns({ where: { id: { in: ids } }, take: 2 });
    return { length: rows.length, inSet: rows.every((row) => ids.includes(row.id)) };
  }),
  readCase("findRuns by id in compared on a time, set and null", async (store, runId) => {
    const completedAt = at("11:00:00.000");
    const completed = await relatedRun(store, runId, 1, { completedAt });
    const answers: Record<string, unknown> = {};
    for (const operator of ["lt", "lte", "gt", "gte"] as const) {
      answers[operator] = sortedById(
        await store.findRuns({
          where: { id: { in: [runId, completed] }, completedAt: { [operator]: completedAt } },
          select: { id: true },
        })
      );
    }
    return answers;
  }),
  readCase("findRunsByIds with a select of output", async (store, runId) => {
    const second = await relatedRun(store, runId, 1, { output: '{"second":true}' });
    const unknown = relatedRunId(runId, 2);
    return entriesByKey(
      await store.findRunsByIds([runId, second, unknown], { select: { output: true } })
    );
  }),
  readCase("findRunsByIds with no projection", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return entriesByKey(await store.findRunsByIds([runId, second, relatedRunId(runId, 2)]));
  }),
  readCase("findRunsByIds with a select naming id", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return entriesByKey(
      await store.findRunsByIds([runId, second], { select: { id: true, friendlyId: true } })
    );
  }),
  readCase("findRunsByIds with an empty list", async (store) =>
    entriesByKey(await store.findRunsByIds([]))
  ),
  readCase("findRunsByIds with an include of batch", async (store, runId) => {
    const second = await relatedRun(store, runId, 1);
    return entriesByKey(
      await store.findRunsByIds([runId, second], {
        include: { batch: { select: { friendlyId: true } } },
      })
    );
  }),
  readCase("findRuns by id in ordered by public id, descending", async (store, runId) => {
    const ids = [runId, await relatedRun(store, runId, 1), await relatedRun(store, runId, 2)];
    return store.findRuns({
      where: { id: { in: ids } },
      select: { friendlyId: true },
      orderBy: { friendlyId: "desc" },
    });
  }),
  readCase("findRuns by id in ordered by an Int and by a Float", async (store, runId) => {
    const second = await relatedRun(store, runId, 1, { priorityMs: 1_000, costInCents: 2.5 });
    const third = await relatedRun(store, runId, 2, { priorityMs: 30_000, costInCents: 1.25 });
    const where = { id: { in: [runId, second, third] } };
    const select = { id: true, priorityMs: true, costInCents: true };
    return {
      byInt: await store.findRuns({ where, select, orderBy: { priorityMs: "asc" } }),
      byFloat: await store.findRuns({ where, select, orderBy: { costInCents: "desc" } }),
    };
  }),
  readCase("findRun with the run retrieve API's select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: API_RETRIEVE_RUN_SELECT }
    )
  ),
  readCase("findRun with the span presenter's select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: SPAN_PRESENTER_SELECT }
    )
  ),
  readCase("findRun with the run presenter's select", (store, runId) =>
    store.findRun({ friendlyId: `run_${runId}` }, { select: RUN_PRESENTER_SELECT })
  ),
  readCase("findRun with the metadata update's select", (store, runId) =>
    store.findRun(
      { runtimeEnvironmentId: `env_${runId}`, id: runId },
      { select: UPDATE_METADATA_SELECT }
    )
  ),
  readCase("findRun with the target stream routes' select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: TARGET_STREAM_SELECT }
    )
  ),
  readCase("findRun with the append stream route's select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: APPEND_STREAM_SELECT }
    )
  ),
  readCase("findRun with the realtime routes' include of batch", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { include: { batch: { select: { friendlyId: true } } } }
    )
  ),
  readCase("findRun with the stream route's select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: STREAM_SELECT }
    )
  ),
  readCase("findRun with the packets route's select", (store, runId) =>
    store.findRun(
      { friendlyId: `run_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: PACKETS_SELECT }
    )
  ),
  readCase("findRun with the run inspector's select", (store, runId) =>
    store.findRun({ friendlyId: `run_${runId}` }, { select: RUN_INSPECTOR_SELECT })
  ),
  readCase("findRuns by id in with the batch results' member select", (store, runId) =>
    store.findRuns({ where: { id: { in: [runId] } }, select: BATCH_MEMBER_RUN_SELECT })
  ),
  snapshotCase("createExecutionSnapshot after the birth, then the latest", async (store, runId) => {
    await createdWithBirth(store, runId);
    const written = await store.createExecutionSnapshot(transitionInput(runId, 1));
    return {
      written: snapshotOutcome(written, { write: true }),
      latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
    };
  }),
  snapshotCase(
    "findExecutionSnapshot by id with its waitpoints and checkpoint",
    async (store, runId) => {
      await transitioned(store, runId, 1);
      return snapshotOutcome(
        await store.findExecutionSnapshot({
          where: { runId, id: `t1_${runId}` },
          include: { completedWaitpoints: true, checkpoint: true },
        })
      );
    }
  ),
  snapshotCase("findExecutionSnapshot for an id the run does not have", async (store, runId) => {
    await transitioned(store, runId, 1);
    return store.findExecutionSnapshot({
      where: { runId, id: `unknown_${runId}` },
      include: { completedWaitpoints: true, checkpoint: true },
    });
  }),
  snapshotCase(
    "findManyExecutionSnapshots, the engine's window, after three transitions",
    async (store, runId) => {
      await transitioned(store, runId, 3);
      const window = await store.findManyExecutionSnapshots({
        where: { runId, isValid: true, createdAt: { gt: snapshotAt(0) } },
        include: { checkpoint: true },
        orderBy: { createdAt: "desc" },
        take: 2,
      });
      return window.map((row) => snapshotOutcome(row));
    }
  ),
  snapshotCase(
    "completed waitpoint ids of the latest and of an unknown snapshot",
    async (store, runId) => {
      await transitioned(store, runId, 1);
      const ids = async (snapshotId: string) => [
        await store.findSnapshotCompletedWaitpointIds(snapshotId, undefined, runId),
        await store.findSnapshotCompletedWaitpointIdsWithPresence(snapshotId, undefined, runId),
      ];
      return { latest: await ids(`t1_${runId}`), unknown: await ids(`unknown_${runId}`) };
    }
  ),
  snapshotCase(
    "findLatestExecutionSnapshot scoped to another environment",
    async (store, runId) => {
      await transitioned(store, runId, 1);
      return store.findLatestExecutionSnapshot(runId, undefined, `env_other_${runId}`);
    }
  ),
  snapshotCase("a transition with error set, then the latest", async (store, runId) => {
    await transitioned(store, runId, 1);
    const written = await store.createExecutionSnapshot(
      transitionInput(runId, 2, { error: "boom" })
    );
    return {
      written: snapshotOutcome(written, { write: true }),
      latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
      byId: snapshotOutcome(
        await store.findExecutionSnapshot({
          where: { runId, id: `t2_${runId}` },
          include: { completedWaitpoints: true, checkpoint: true },
        })
      ),
    };
  }),
  snapshotCase("a transition of a DEQUEUED run, then the latest", async (store, runId) => {
    await createdWithBirth(store, runId);
    const written = await store.createExecutionSnapshot(
      transitionInput(runId, 1, { run: { id: runId, status: "DEQUEUED", attemptNumber: 1 } })
    );
    return {
      written: snapshotOutcome(written, { write: true }),
      latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
    };
  }),
  snapshotCase("createExecutionSnapshot repeated with the same input", async (store, runId) => {
    await createdWithBirth(store, runId);
    const first = await store.createExecutionSnapshot(transitionInput(runId, 1));
    const second = await store.createExecutionSnapshot(transitionInput(runId, 1));
    const latest = await store.findLatestExecutionSnapshot(runId);
    return {
      first: snapshotOutcome(first, { write: true }),
      second: snapshotOutcome(second, { write: true }),
      latest: snapshotOutcome(latest),
    };
  }),
  waitsCase("blockRunWithWaitpointEdges on two waitpoints, read by run", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1), waitpointOf(runId, 2)]);
    return readByRun(store, runId);
  }),
  waitsCase("the same block twice adds nothing", async (store, runId) => {
    await created(store, runId);
    const waitpointIds = [waitpointOf(runId, 1), waitpointOf(runId, 2)];
    await blocked(store, runId, waitpointIds);
    await blocked(store, runId, waitpointIds);
    return readByRun(store, runId);
  }),
  waitsCase("batch edges at index 0, 1 and 0 again", async (store, runId) => {
    await created(store, runId);
    const batchId = `batch_${runId}`;
    for (const batchIndex of [0, 1, 0]) {
      await blocked(store, runId, [waitpointOf(runId, 1)], { batchId, batchIndex });
    }
    return readByRun(store, runId);
  }),
  waitsCase("read by run with readRunBlockState's select", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1)], {
      batchId: `batch_${runId}`,
      batchIndex: 0,
    });
    await blocked(store, runId, [waitpointOf(runId, 2)]);
    return edgesOutcome(
      await store.findManyTaskRunWaitpoints({
        where: { taskRunId: runId },
        select: { id: true, batchId: true, batchIndex: true, waitpointId: true, taskRunId: true },
      })
    );
  }),
  waitsCase("read by waitpoint with completion's select", async (store, runId) => {
    await threeBlocked(store, runId);
    return edgesOutcome(
      await store.findManyTaskRunWaitpoints({
        where: { waitpointId: waitpointOf(runId, 1) },
        select: { taskRunId: true, spanIdToComplete: true, createdAt: true },
      })
    );
  }),
  waitsCase("read by waitpoint in the MCP tool's shape, both orders", async (store, runId) => {
    await threeBlocked(store, runId);
    const read = (order: "asc" | "desc") =>
      store.findManyTaskRunWaitpoints({
        where: { waitpointId: waitpointOf(runId, 1) },
        select: { taskRunId: true },
        orderBy: { taskRunId: order },
        take: 2,
      });
    const withoutId = (rows: Array<Record<string, unknown>>) =>
      rows.map(({ id: _id, ...rest }) => rest);
    return { asc: withoutId(await read("asc")), desc: withoutId(await read("desc")) };
  }),
  waitsCase("the reads and the delete with { equals } conditions", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1)]);
    const byRun = await store.findManyTaskRunWaitpoints({
      where: { taskRunId: { equals: runId } },
    });
    const byWaitpoint = await store.findManyTaskRunWaitpoints({
      where: { waitpointId: { equals: waitpointOf(runId, 1) } },
    });
    const deleted = await store.deleteManyTaskRunWaitpoints({
      where: { taskRunId: { equals: runId } },
    });
    return { byRun: edgesOutcome(byRun), byWaitpoint: edgesOutcome(byWaitpoint), deleted };
  }),
  waitsCase("deleteManyTaskRunWaitpoints by run", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1), waitpointOf(runId, 2)]);
    const deleted = await store.deleteManyTaskRunWaitpoints({ where: { taskRunId: runId } });
    return { deleted, after: await readByRun(store, runId) };
  }),
  waitsCase("deleteManyTaskRunWaitpoints by run and one edge's id", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1), waitpointOf(runId, 2)]);
    const edges = await store.findManyTaskRunWaitpoints({ where: { taskRunId: runId } });
    const first = edges.find((edge) => edge.waitpointId === waitpointOf(runId, 1))!;
    const deleted = await store.deleteManyTaskRunWaitpoints({
      where: { taskRunId: runId, id: { in: [first.id] } },
    });
    return { deleted, after: await readByRun(store, runId) };
  }),
  waitsCase("deleteManyTaskRunWaitpoints matching nothing", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1)]);
    const deleted = await store.deleteManyTaskRunWaitpoints({
      where: { taskRunId: runId, id: { in: [UNMATCHED_EDGE_ID] } },
    });
    return { deleted, after: await readByRun(store, runId) };
  }),
  waitsCase("findWaitpointConnectedRunIds after a block and a delete", async (store, runId) => {
    await created(store, runId);
    await blocked(store, runId, [waitpointOf(runId, 1)]);
    const afterBlock = await store.findWaitpointConnectedRunIds(waitpointOf(runId, 1));
    await store.deleteManyTaskRunWaitpoints({ where: { taskRunId: runId } });
    return {
      afterBlock,
      afterDelete: await store.findWaitpointConnectedRunIds(waitpointOf(runId, 1)),
    };
  }),
  waitsCase("pending counts for waitpoints neither store holds", async (store, runId) => {
    await created(store, runId);
    const ids = [waitpointOf(runId, 1), waitpointOf(runId, 2)];
    return [
      await store.countPendingWaitpoints(ids),
      await store.countPendingWaitpoints(ids, undefined, runId),
      await store.countPendingWaitpointsWithPresence(ids),
    ];
  }),
  waitsCase("the reads of what neither store holds", async (store, runId) => {
    await created(store, runId);
    const waitpointId = waitpointOf(runId, 1);
    return [
      await store.findWaitpoint({ where: { id: waitpointId } }),
      await store.findWaitpointOnPrimary({ where: { id: waitpointId } }),
      await store.findManyWaitpoints({ where: { id: { in: [waitpointId] } } }),
      await store.findTaskRunAttempt({ where: { taskRunId: runId } }),
      await store.findTaskRunCheckpointById(`cp_${runId}`, runId),
      await store.findBatchTaskRunById(`batch_${runId}`),
      await store.findBatchTaskRunByFriendlyId(`batch_${runId}`, `env_${runId}`),
      await store.findBatchTaskRunByIdempotencyKey(`env_${runId}`, `key_${runId}`),
      await store.countBatchTaskRunItems({ batchTaskRunId: `batch_${runId}` }),
      await store.findManyWaitpointTags({ where: { environmentId: `env_${runId}` } }),
      await store.findRunsByIdempotencyKeys({
        runtimeEnvironmentId: `env_${runId}`,
        taskIdentifier: "task",
        idempotencyKeys: [`key_${runId}`],
      }),
      await store.clearIdempotencyKey({ byId: { runId, idempotencyKey: `key_${runId}` } }),
      await store.clearIdempotencyKey({
        byPredicate: {
          idempotencyKey: `key_${runId}`,
          taskIdentifier: "task",
          runtimeEnvironmentId: `env_${runId}`,
        },
      }),
    ];
  }),
  entryCase("findRun by span id and environment, the span panel's select", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRun(
      { spanId: `span_${runId}`, runtimeEnvironmentId: `env_${runId}` },
      { select: SPAN_PRESENTER_SELECT }
    );
  }),
  entryCase("findRun by span id in another environment", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRun(
      { spanId: `span_${runId}`, runtimeEnvironmentId: `env_other_${runId}` },
      { select: SPAN_PRESENTER_SELECT }
    );
  }),
  entryCase("findRun by span id and environment equals", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRun({
      spanId: { equals: `span_${runId}` },
      runtimeEnvironmentId: { equals: `env_${runId}` },
    });
  }),
  entryCase("findRun by a span id no run has", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRun({ spanId: `span_none_${runId}`, runtimeEnvironmentId: `env_${runId}` });
  }),
  entryCase(
    "findRunOrThrow by a span id no run has",
    async (store, runId) => {
      await entryRun(store, runId, 0);
      return store.findRunOrThrow({
        spanId: `span_none_${runId}`,
        runtimeEnvironmentId: `env_${runId}`,
      });
    },
    { throws: true }
  ),
  entryCase("findRuns by parent span id, the span panel's select", async (store, runId) => {
    await threeChildren(store, runId);
    return sortedById(
      await store.findRuns({
        where: { parentSpanId: `parent_${runId}` },
        select: GET_SPAN_CHILDREN_SELECT,
      })
    );
  }),
  ...(
    [
      ["the spans route's", SPANS_ROUTE_SELECT],
      ["the MCP tool's", MCP_SPAN_SELECT],
    ] as const
  ).map(([caller, select]) =>
    entryCase(
      `findRuns by environment and parent span id, ${caller} select`,
      async (store, runId) => {
        await threeChildren(store, runId);
        return sortedById(
          await store.findRuns({
            take: 50,
            select,
            where: { runtimeEnvironmentId: `env_${runId}`, parentSpanId: `parent_${runId}` },
          })
        );
      }
    )
  ),
  entryCase("findRuns by a parent span id no run has", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRuns({ where: { parentSpanId: `parent_none_${runId}` } });
  }),
  entryCase("findRuns by parent span id, oldest first, second page", async (store, runId) => {
    await entryRun(store, runId, 0, { createdAt: at("10:00:02.000") });
    await entryRun(store, runId, 1, { createdAt: at("10:00:03.000") });
    await entryRun(store, runId, 2, { createdAt: at("10:00:01.000") });
    return store.findRuns({
      where: { parentSpanId: `parent_${runId}` },
      orderBy: { createdAt: "asc" },
      skip: 1,
      take: 1,
    });
  }),
  entryCase("findRuns by parent span id and status", async (store, runId) => {
    await entryRun(store, runId, 0);
    await entryRun(store, runId, 1, { status: "PENDING" });
    return store.findRuns({ where: { parentSpanId: `parent_${runId}`, status: "PENDING" } });
  }),
  entryCase("findRun by idempotency key", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRun({
      idempotencyKey: `key_${runId}`,
      runtimeEnvironmentId: `env_${runId}`,
      taskIdentifier: "create-task",
    });
  }),
  entryCase(
    "findRunOrThrow by idempotency key",
    async (store, runId) => {
      await entryRun(store, runId, 0);
      return store.findRunOrThrow({
        idempotencyKey: `key_${runId}`,
        runtimeEnvironmentId: `env_${runId}`,
        taskIdentifier: "create-task",
      });
    },
    { throws: true }
  ),
  entryCase("findRuns by batch id and environment", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRuns({
      where: { batchId: `batch_${runId}`, runtimeEnvironmentId: `env_${runId}` },
    });
  }),
  entryCase("findRuns by parent run id", async (store, runId) => {
    await entryRun(store, runId, 0);
    return store.findRuns({ where: { parentTaskRunId: runId } });
  }),
  queueCase(
    "lockRunToWorker after the birth, then the run and the latest",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const locked = await store.lockRunToWorker(runId, lockInput(runId));
      return {
        locked,
        run: await store.findRun({ id: runId }),
        latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
      };
    }
  ),
  queueCase("lockRunToWorker with null versions and limits, then the run", async (store, runId) => {
    await createdWithBirth(store, runId);
    const locked = await store.lockRunToWorker(
      runId,
      lockInput(runId, {
        sdkVersion: null,
        cliVersion: null,
        maxDurationInSeconds: null,
        maxAttempts: undefined,
        lockedRetryConfig: undefined,
      })
    );
    // The lock answers `lockedRunSelect` only; the versions it leaves are read from the run.
    return { locked, run: await store.findRun({ id: runId }) };
  }),
  queueCase(
    "lockRunToWorker for a run never created",
    (store, runId) => store.lockRunToWorker(runId, lockInput(runId)),
    { throws: true }
  ),
  queueCase("requeueRun to another worker queue, then the run", async (store, runId) => {
    await createdWithBirth(store, runId);
    const requeued = await store.requeueRun(runId, {
      select: { id: true, status: true, attemptNumber: true },
      workerQueue: "worker-queue-moved",
    });
    return { requeued, run: await store.findRun({ id: runId }) };
  }),
  queueCase(
    "requeueRun with an id select and no worker queue, then the run",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const requeued = await store.requeueRun(runId, { select: { id: true } });
      return { requeued, run: await store.findRun({ id: runId }) };
    }
  ),
  queueCase(
    "requeueRun for a run never created",
    (store, runId) => store.requeueRun(runId, { select: { id: true } }),
    { throws: true }
  ),
  unitCase("a unit that requeues and reads the run back", async (store, runId) => {
    await createdWithBirth(store, runId);
    const value = await store.runInTransaction(runId, async (unit, tx) => {
      await unit.requeueRun(runId, MOVED, tx);
      return unit.findRunOrThrow({ id: runId }, tx);
    });
    return { value, run: await store.findRun({ id: runId }) };
  }),
  unitCase("a unit that requeues and then throws", async (store, runId) => {
    await createdWithBirth(store, runId);
    let calls = 0;
    const error = await outcomeOf(() =>
      store.runInTransaction(runId, async (unit, tx) => {
        calls++;
        await unit.requeueRun(runId, MOVED, tx);
        throw new Error("callback failed");
      })
    );
    return { error, calls, run: await store.findRun({ id: runId }) };
  }),
  unitCase("a unit of a requeue and a snapshot", async (store, runId) => {
    await createdWithBirth(store, runId);
    const value = await store.runInTransaction(runId, async (unit, tx) => {
      const requeued = await unit.requeueRun(runId, MOVED, tx);
      const written = await unit.createExecutionSnapshot(
        transitionInput(runId, 1, {
          run: { id: runId, status: "PENDING" },
          snapshot: { executionStatus: "QUEUED", description: "Run was QUEUED" },
        }),
        tx
      );
      return { requeued, written: snapshotOutcome(written, { write: true }) };
    });
    return {
      value,
      run: await store.findRun({ id: runId }),
      latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
    };
  }),
  unitCase(
    "a unit that requeues a run never created",
    (store, runId) =>
      store.runInTransaction(runId, (unit, tx) => unit.requeueRun(runId, MOVED, tx)),
    { throws: true }
  ),
  attemptCase("startAttempt of a first attempt, then the run", async (store, runId) => {
    await lockedAfterBirth(store, runId);
    const started = await store.startAttempt(runId, FIRST_ATTEMPT, {
      select: START_ATTEMPT_SELECT,
    });
    return { started, run: await store.findRun({ id: runId }) };
  }),
  attemptCase("startAttempt of a second attempt, then the run", async (store, runId) => {
    await lockedAfterBirth(store, runId);
    await store.startAttempt(runId, FIRST_ATTEMPT, { select: START_ATTEMPT_SELECT });
    const started = await store.startAttempt(
      runId,
      { attemptNumber: 2, isWarmStart: true },
      { select: START_ATTEMPT_SELECT }
    );
    return { started, run: await store.findRun({ id: runId }) };
  }),
  attemptCase("the attempt-start unit, then the run and the latest", async (store, runId) => {
    await lockedAfterBirth(store, runId);
    const value = await store.runInTransaction(runId, async (unit, tx) => {
      const run = await unit.startAttempt(
        runId,
        FIRST_ATTEMPT,
        { select: START_ATTEMPT_SELECT },
        tx
      );
      const written = await unit.createExecutionSnapshot(
        buildActiveRunSnapshotInput(runId, {
          id: `exec_${runId}`,
          createdAt: snapshotAt(2),
          previousSnapshotId: `lock_${runId}`,
        }),
        tx
      );
      return { run, written: snapshotOutcome(written, { write: true }) };
    });
    return {
      value,
      run: await store.findRun({ id: runId }),
      latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
    };
  }),
  ...[
    ["with", "large-1x"],
    ["without", undefined],
  ].map(([label, machinePreset]) =>
    attemptCase(
      `recordRetryOutcome ${label} a machine preset, then the run`,
      async (store, runId) => {
        await lockedAfterBirth(store, runId);
        const recorded = await store.recordRetryOutcome(
          runId,
          { machinePreset, usageDurationMs: 3_000, costInCents: 2.25 },
          { select: RETRY_SELECT }
        );
        return { recorded, run: await store.findRun({ id: runId }) };
      }
    )
  ),
  ...[
    ["with", {}],
    ["without", { output: undefined }],
  ].map(([label, extra]) =>
    attemptCase(
      `completeAttemptSuccess ${label} an output, then the run and the latest`,
      async (store, runId) => {
        await lockedAfterBirth(store, runId);
        const completed = await store.completeAttemptSuccess(
          runId,
          completionInput(runId, extra as Record<string, unknown>),
          { select: COMPLETE_SELECT }
        );
        return {
          completed,
          run: await store.findRun({ id: runId }),
          runs: await store.findRuns({ where: { id: { in: [runId] } } }),
          latest: snapshotOutcome(await store.findLatestExecutionSnapshot(runId)),
        };
      }
    )
  ),
  attemptCase(
    "startAttempt for a run never created",
    (store, runId) => store.startAttempt(runId, FIRST_ATTEMPT, { select: START_ATTEMPT_SELECT }),
    { throws: true }
  ),
  attemptCase(
    "recordRetryOutcome for a run never created",
    (store, runId) =>
      store.recordRetryOutcome(
        runId,
        { usageDurationMs: 3_000, costInCents: 2.25 },
        { select: RETRY_SELECT }
      ),
    { throws: true }
  ),
  attemptCase(
    "completeAttemptSuccess for a run never created",
    (store, runId) =>
      store.completeAttemptSuccess(runId, completionInput(runId), { select: COMPLETE_SELECT }),
    { throws: true }
  ),
  ...PERMANENT_FAILURE_STATUSES.map((status) =>
    statusCase(`failRunPermanently with ${status}, then the run`, async (store, runId) => {
      await createdWithBirth(store, runId);
      const failed = await store.failRunPermanently(runId, failure(status), {
        select: FAIL_SELECT,
      });
      return { failed, run: await store.findRun({ id: runId }) };
    })
  ),
  statusCase("suspendForCheckpoint, then the run", async (store, runId) => {
    await createdWithBirth(store, runId);
    const suspended = await store.suspendForCheckpoint(runId, { include: {} });
    return { suspended, run: await store.findRun({ id: runId }) };
  }),
  statusCase("resumeFromCheckpoint, then the run", async (store, runId) => {
    await createdWithBirth(store, runId);
    const resumed = await store.resumeFromCheckpoint(runId, { select: RESUME_SELECT });
    return { resumed, run: await store.findRun({ id: runId }) };
  }),
  statusCase(
    "failRunPermanently for a run never created",
    (store, runId) => store.failRunPermanently(runId, failure("CRASHED"), { select: FAIL_SELECT }),
    { throws: true }
  ),
  statusCase(
    "suspendForCheckpoint for a run never created",
    (store, runId) => store.suspendForCheckpoint(runId, { include: {} }),
    { throws: true }
  ),
  statusCase(
    "resumeFromCheckpoint for a run never created",
    (store, runId) => store.resumeFromCheckpoint(runId, { select: RESUME_SELECT }),
    { throws: true }
  ),
  markerCase("markRunWaitpointsOnStore on the fixture's annotations", async (store, runId) => {
    await createdWithBirth(store, runId);
    const marked = await store.markRunWaitpointsOnStore(runId);
    return { marked, run: await store.findRun({ id: runId }, MARKED_READ) };
  }),
  ...(
    [
      ["no annotations", undefined],
      ["annotations that are an array", ["a"]],
      ["a false marker and another key", { waitpointsOnStore: false, keep: 1 }],
      ["a marker that is a string, not true", { waitpointsOnStore: "true", keep: 1 }],
      ["an empty object", {}],
      // Fifteen significant digits, which Lua's JSON encoder would round to fourteen. A number of
      // seventeen digits is not used: the counterpart's own read of it already differs.
      ["a fraction and a path", { ratio: 0.123456789012345, path: "a/b" }],
    ] as const
  ).map(([label, annotations]) =>
    markerCase(`markRunWaitpointsOnStore on ${label}`, (store, runId) =>
      markedWith(store, runId, annotations)
    )
  ),
  markerCase("markRunWaitpointsOnStore twice", async (store, runId) => {
    const first = await markedWith(store, runId, undefined);
    const second = await store.markRunWaitpointsOnStore(runId);
    const run = await store.findRun({ id: runId }, MARKED_READ);
    return {
      second,
      run,
      updatedAtUnchanged: run?.updatedAt.getTime() === first.run?.updatedAt.getTime(),
    };
  }),
  markerCase(
    "markRunWaitpointsOnStore for a run never created",
    (store, runId) => store.markRunWaitpointsOnStore(runId),
    { throws: true }
  ),
  changeCase("updateMetadata without the version, then the run", async (store, runId) => {
    await created(store, runId);
    const updated = await store.updateMetadata(runId, metadataSet(), {});
    return { updated, run: await store.findRun({ id: runId }, METADATA_READ) };
  }),
  changeCase("updateMetadata with the matching version, then the run", async (store, runId) => {
    await created(store, runId);
    const expectedMetadataVersion = await versionOf(store, runId);
    const updated = await store.updateMetadata(runId, metadataSet(), { expectedMetadataVersion });
    return { updated, run: await store.findRun({ id: runId }, METADATA_READ) };
  }),
  changeCase("updateMetadata with a stale version, then the run", async (store, runId) => {
    await created(store, runId);
    const expectedMetadataVersion = (await versionOf(store, runId)) + 5;
    const updated = await store.updateMetadata(runId, metadataSet(), { expectedMetadataVersion });
    return { updated, run: await store.findRun({ id: runId }, METADATA_READ) };
  }),
  changeCase("updateMetadata removing the metadata, then the run", async (store, runId) => {
    await created(store, runId);
    const updated = await store.updateMetadata(runId, metadataSet(null), {});
    return { updated, run: await store.findRun({ id: runId }, METADATA_READ) };
  }),
  changeCase("updateMetadata twice with the same version, then the run", async (store, runId) => {
    await created(store, runId);
    const expectedMetadataVersion = await versionOf(store, runId);
    const first = await store.updateMetadata(runId, metadataSet(), { expectedMetadataVersion });
    const second = await store.updateMetadata(runId, metadataSet('{"b":2}'), {
      expectedMetadataVersion,
    });
    return { first, second, run: await store.findRun({ id: runId }, METADATA_READ) };
  }),
  changeCase("updateMetadata past the Int range, then the run", async (store, runId) => {
    await created(store, runId);
    const toLargest = { ...metadataSet(), metadataVersion: { increment: 2_147_483_646 } };
    const largest = await store.updateMetadata(runId, toLargest, {});
    const past = await outcomeOf(() => store.updateMetadata(runId, metadataSet('{"b":2}'), {}));
    const pastWithVersion = await outcomeOf(() =>
      store.updateMetadata(runId, metadataSet('{"b":2}'), {
        expectedMetadataVersion: 2_147_483_647,
      })
    );
    return {
      largest,
      past,
      pastWithVersion,
      run: await store.findRun({ id: runId }, METADATA_READ),
    };
  }),
  changeCase("pushTags, then the run's tags", async (store, runId) => {
    await created(store, runId);
    const pushed = await store.pushTags(runId, ["t1", "t2"], {
      runtimeEnvironmentId: `env_${runId}`,
    });
    return { pushed, run: await listRead(store, runId) };
  }),
  changeCase(
    "pushTags twice with an overlapping tag, then the run's tags",
    async (store, runId) => {
      await created(store, runId);
      const where = { runtimeEnvironmentId: `env_${runId}` };
      const first = await store.pushTags(runId, ["t1", "t2"], where);
      const second = await store.pushTags(runId, ["t2", "t3"], where);
      return { first, second, run: await listRead(store, runId) };
    }
  ),
  changeCase("pushTags in another environment, then the run's tags", async (store, runId) => {
    await created(store, runId);
    const pushed = await outcomeOf(() =>
      store.pushTags(runId, ["t1"], { runtimeEnvironmentId: "env_other" })
    );
    return { pushed, run: await listRead(store, runId) };
  }),
  changeCase("pushRealtimeStream twice, then the run's streams", async (store, runId) => {
    await created(store, runId);
    const first = await store.pushRealtimeStream(runId, "stream-1");
    const second = await store.pushRealtimeStream(runId, "stream-2");
    return { first, second, run: await listRead(store, runId) };
  }),
  membershipCase(
    "recordBulkActionMembership twice, then the run's bulk actions",
    async (store, runId) => {
      await created(store, runId);
      const first = await store.recordBulkActionMembership(runId, "bulk_1");
      const second = await store.recordBulkActionMembership(runId, "bulk_2");
      return { first, second, run: await listRead(store, runId) };
    }
  ),
  ...CHANGE_WRITES.map(([label, write]) =>
    (label === "recordBulkActionMembership" ? membershipCase : changeCase)(
      `${label} on a completed run, then the run`,
      async (store, runId) => {
        await completedRun(store, runId);
        const written = await write(store, runId);
        return {
          written,
          run: await store.findRun({ id: runId }, METADATA_READ),
          lists: await listRead(store, runId),
        };
      }
    )
  ),
  ...CHANGE_WRITES.map(([label, write]) =>
    (label === "recordBulkActionMembership" ? membershipCase : changeCase)(
      `${label} for a run never created`,
      (store, runId) => write(store, runId),
      // A versioned metadata write answers `{ count: 0 }`; every other write throws.
      label === "updateMetadata with the version" ? {} : { throws: true }
    )
  ),
  bornFinalCase("createFailedRun of a child, then the run and the latest", async (store, runId) => {
    const parent = await relatedRun(store, runId, 1);
    const failed = await store.createFailedRun(
      buildActiveRunFailedInput(runId, {
        data: {
          parentTaskRunId: parent,
          rootTaskRunId: parent,
          depth: 1,
          resumeParentOnCompletion: true,
        },
      })
    );
    return {
      failed,
      run: await store.findRun({ id: runId }),
      latest: await store.findLatestExecutionSnapshot(runId),
    };
  }),
  bornFinalCase("createFailedRun with a held run id", async (store, runId) => {
    await store.createFailedRun(buildActiveRunFailedInput(runId));
    const second = await outcomeOf(() => store.createFailedRun(buildActiveRunFailedInput(runId)));
    return { second, run: await store.findRun({ id: runId }) };
  }),
  bornFinalCase(
    "createFailedRun with no parent, then tags and a bulk action",
    async (store, runId) => {
      const failed = await store.createFailedRun(buildActiveRunFailedInput(runId));
      const tagged = await store.pushTags(runId, ["t1"], { runtimeEnvironmentId: `env_${runId}` });
      const member = await store.recordBulkActionMembership(runId, "bulk_1");
      return { failed, tagged, member, run: await store.findRun({ id: runId }) };
    }
  ),
  bornFinalCase("createRun with Json numbers, then the annotations", async (store, runId) => {
    await store.createRun(
      buildActiveRunCreateInput(runId, {
        data: { annotations: JSON_NUMBERS } as Partial<CreateRunData>,
      })
    );
    return store.findRun({ id: runId }, { select: { annotations: true } });
  }),
  bornFinalCase(
    "createRun with the largest finite Json numbers, then the annotations",
    async (store, runId) => {
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          data: { annotations: JSON_NUMBER_EXTREMES } as Partial<CreateRunData>,
        })
      );
      return store.findRun({ id: runId }, { select: { annotations: true } });
    }
  ),
  bornFinalCase("startAttempt with Json numbers, then the annotations", async (store, runId) => {
    await lockedAfterBirth(store, runId);
    await store.startAttempt(
      runId,
      { ...FIRST_ATTEMPT, annotations: JSON_NUMBERS },
      { select: { annotations: true } }
    );
    return store.findRun({ id: runId }, { select: { annotations: true } });
  }),
  bornFinalCase("createFailedRun with Json numbers, then the error", async (store, runId) => {
    await store.createFailedRun(
      buildActiveRunFailedInput(runId, {
        data: { error: { type: "STRING_ERROR", raw: "failed", numbers: JSON_NUMBERS } },
      })
    );
    return store.findRun({ id: runId }, { select: { error: true } });
  }),
  membershipCase("cancelRun on a created run, then the run", async (store, runId) => {
    await created(store, runId);
    const cancelled = await store.cancelRun(runId, cancelInput(), { select: CANCEL_RUN_SELECT });
    return { cancelled, run: await store.findRun({ id: runId }) };
  }),
  membershipCase("cancelRun with a bulk action, then the run", async (store, runId) => {
    await created(store, runId);
    const cancelled = await store.cancelRun(runId, cancelInput({ bulkActionId: "bulk_1" }), {
      select: CANCEL_RUN_SELECT,
    });
    return { cancelled, run: await store.findRun({ id: runId }) };
  }),
  membershipCase("cancelRun without completedAt, then the run", async (store, runId) => {
    await store.createRun(
      buildActiveRunCreateInput(runId, {
        data: { completedAt: snapshotAt(2) } as Partial<CreateRunData>,
      })
    );
    const cancelled = await store.cancelRun(runId, cancelInput({ completedAt: undefined }), {
      select: CANCEL_RUN_SELECT,
    });
    return { cancelled, run: await store.findRun({ id: runId }) };
  }),
  membershipCase("cancelRun with usage and cost, then the run", async (store, runId) => {
    await created(store, runId);
    const cancelled = await store.cancelRun(
      runId,
      cancelInput({ usageDurationMs: 4_321, costInCents: 2.5 }),
      { select: CANCEL_RUN_SELECT }
    );
    return { cancelled, run: await store.findRun({ id: runId }) };
  }),
  membershipCase(
    "cancelRun on a completed run with a bulk action, then the run",
    async (store, runId) => {
      await completedRun(store, runId);
      const cancelled = await store.cancelRun(runId, cancelInput({ bulkActionId: "bulk_1" }), {
        select: CANCEL_RUN_SELECT,
      });
      const run = await store.findRun(
        { id: runId },
        { select: { status: true, completedAt: true, error: true, bulkActionGroupIds: true } }
      );
      return { cancelled, run };
    }
  ),
  membershipCase(
    "cancelRun for a run never created",
    (store, runId) => store.cancelRun(runId, cancelInput(), { select: CANCEL_RUN_SELECT }),
    { throws: true }
  ),
  ttlCase("expireRun on a run not parked, then the run and the latest", async (store, runId) => {
    await notParkedWithBirth(store, runId);
    const expired = await store.expireRun(runId, expireInput(runId), { select: EXPIRE_RUN_SELECT });
    return {
      expired,
      run: await store.findRun({ id: runId }),
      latest: await latestOf(store, runId),
    };
  }),
  ttlCase("expireRun on a completed run, then the run and the latest", async (store, runId) => {
    await completedRun(store, runId);
    const expired = await store.expireRun(runId, expireInput(runId), { select: EXPIRE_RUN_SELECT });
    return {
      expired,
      run: await store.findRun({ id: runId }),
      latest: await latestOf(store, runId),
    };
  }),
  ttlCase(
    "expireRun for a run never created",
    (store, runId) => store.expireRun(runId, expireInput(runId), { select: EXPIRE_RUN_SELECT }),
    { throws: true }
  ),
  pendingVersionCase(
    "parkPendingVersion on a run not parked, then the run",
    async (store, runId) => {
      await notParkedWithBirth(store, runId);
      const parked = await store.parkPendingVersion(
        runId,
        { statusReason: "NO_DEPLOYMENT" },
        { select: PARK_SELECT }
      );
      return { parked, run: await store.findRun({ id: runId }) };
    }
  ),
  ...(
    [
      ["", undefined],
      [
        " with the pin fields",
        {
          lockedToVersionId: "worker_version_pin",
          taskVersion: "20260301.3",
          sdkVersion: "4.6.2",
          cliVersion: "4.6.3",
        },
      ],
      [" to DELAYED", { status: "DELAYED" }],
    ] as const
  ).map(([label, args]) =>
    pendingVersionCase(
      `promotePendingVersionRuns on a parked run${label}, then the run`,
      async (store, runId) => {
        await createdWithBirth(store, runId);
        const promoted = await store.promotePendingVersionRuns(runId, args);
        return { promoted, run: await store.findRun({ id: runId }) };
      }
    )
  ),
  pendingVersionCase(
    "promotePendingVersionRuns on a run not parked, then the run",
    async (store, runId) => {
      await notParkedWithBirth(store, runId);
      const promoted = await store.promotePendingVersionRuns(runId, { status: "PENDING" });
      return { promoted, run: await store.findRun({ id: runId }) };
    }
  ),
  pendingVersionCase(
    "the promotion unit on a parked run, then the run and the latest",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const value = await promotionUnit(store, runId);
      return {
        value,
        run: await store.findRun({ id: runId }),
        latest: await latestOf(store, runId),
      };
    }
  ),
  pendingVersionCase(
    "the promotion unit on a run not parked, then the run and the latest",
    async (store, runId) => {
      await notParkedWithBirth(store, runId);
      const value = await promotionUnit(store, runId);
      return {
        value,
        run: await store.findRun({ id: runId }),
        latest: await latestOf(store, runId),
      };
    }
  ),
  pendingVersionCase(
    "expireParkedRun on a parked run, then the run and the latest",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const expired = await store.expireParkedRun(runId, parkedExpireInput(runId));
      return {
        expired,
        run: await store.findRun({ id: runId }),
        latest: await latestOf(store, runId),
      };
    }
  ),
  pendingVersionCase(
    "expireParkedRun on a run not parked, then the run and the latest",
    async (store, runId) => {
      await notParkedWithBirth(store, runId);
      const expired = await store.expireParkedRun(runId, parkedExpireInput(runId));
      return {
        expired,
        run: await store.findRun({ id: runId }),
        latest: await latestOf(store, runId),
      };
    }
  ),
  pendingVersionCase(
    "expireParkedRun twice with the same snapshot id, then the run and the latest",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const first = await store.expireParkedRun(runId, parkedExpireInput(runId));
      const second = await store.expireParkedRun(runId, parkedExpireInput(runId));
      return {
        first,
        second,
        run: await store.findRun({ id: runId }),
        latest: await latestOf(store, runId),
      };
    }
  ),
  pendingVersionCase(
    "parkPendingVersion for a run never created",
    (store, runId) =>
      store.parkPendingVersion(runId, { statusReason: "NO_DEPLOYMENT" }, { select: PARK_SELECT }),
    { throws: true }
  ),
  pendingVersionCase("promotePendingVersionRuns for a run never created", (store, runId) =>
    store.promotePendingVersionRuns(runId, { status: "PENDING" })
  ),
  pendingVersionCase("the promotion unit for a run never created", (store, runId) =>
    promotionUnit(store, runId)
  ),
  pendingVersionCase("expireParkedRun for a run never created", (store, runId) =>
    store.expireParkedRun(runId, parkedExpireInput(runId))
  ),
  {
    name: "findRun for an unknown id with a select naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId }, { select: { id: true, runtimeEnvironment: true } })
      ),
  },
  {
    name: "findRun for an unknown id with an include naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId }, { include: { runtimeEnvironment: true } })
      ),
  },
  {
    name: "findRun for an unknown id with a where naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ id: runId, runtimeEnvironment: { id: "env_other" } })
      ),
  },
  {
    name: "findRun for a public id without its prefix with a select naming runtimeEnvironment",
    group: "Reads by id",
    run: (store, runId) =>
      readRefusalOutcome(store, runId, () =>
        store.findRun({ friendlyId: runId }, { select: { id: true, runtimeEnvironment: true } })
      ),
  },
  {
    name: "one run through every root write, then the runs that end otherwise",
    group: "Root sequence",
    run: rootSequence,
  },
  delayCase("createRun delayed, then the run and the latest", async (store, runId) => {
    await delayedWithBirth(store, runId);
    return { run: await store.findRun({ id: runId }), latest: await latestOf(store, runId) };
  }),
  delayCase("rescheduleRun with the delay only, then the run", async (store, runId) => {
    await delayedWithBirth(store, runId);
    const rescheduled = await store.rescheduleRun(runId, { delayUntil: snapshotAt(40) });
    return { rescheduled, run: await store.findRun({ id: runId }) };
  }),
  delayCase("rescheduleRun with the queue timestamp, then the run", async (store, runId) => {
    await delayedWithBirth(store, runId);
    const rescheduled = await store.rescheduleRun(runId, {
      delayUntil: snapshotAt(40),
      queueTimestamp: snapshotAt(41),
    });
    return { rescheduled, run: await store.findRun({ id: runId }) };
  }),
  delayCase("rescheduleRun with a snapshot, then the run and the latest", async (store, runId) => {
    await delayedWithBirth(store, runId);
    const rescheduled = await store.rescheduleRun(runId, {
      delayUntil: snapshotAt(40),
      queueTimestamp: snapshotAt(40),
      snapshot: rescheduleSnapshot(runId),
    });
    return {
      rescheduled,
      run: await store.findRun({ id: runId }),
      latest: await latestOf(store, runId),
    };
  }),
  delayCase(
    "rescheduleRun of a parked run with a snapshot, then the latest",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const rescheduled = await store.rescheduleRun(runId, {
        delayUntil: snapshotAt(40),
        snapshot: rescheduleSnapshot(runId, {
          executionStatus: "RUN_CREATED",
          runStatus: "PENDING_VERSION",
          description: "Parked run was rescheduled to a future date",
        }),
      });
      return { rescheduled, latest: await latestOf(store, runId) };
    }
  ),
  delayCase("enqueueDelayedRun of a delayed run, then the run", async (store, runId) => {
    await delayedWithBirth(store, runId);
    const enqueued = await store.enqueueDelayedRun(runId, { queuedAt: snapshotAt(31) });
    return { enqueued, run: await store.findRun({ id: runId }) };
  }),
  delayCase(
    "rescheduleRun for a run never created",
    (store, runId) =>
      store.rescheduleRun(runId, {
        delayUntil: snapshotAt(40),
        snapshot: rescheduleSnapshot(runId),
      }),
    { throws: true }
  ),
  delayCase(
    "enqueueDelayedRun for a run never created",
    (store, runId) => store.enqueueDelayedRun(runId, { queuedAt: snapshotAt(31) }),
    { throws: true }
  ),
  debounceCase("createRun debounced and delayed, then the run", async (store, runId) => {
    await delayedWithBirth(store, runId, DEBOUNCE_DATA as Partial<CreateRunData>);
    return store.findRun({ id: runId });
  }),
  ...(
    [
      ["the payload only", { payload: '{"second":true}', payloadType: "application/json" }],
      [
        "every field",
        {
          payload: '{"second":true}',
          payloadType: "application/json",
          metadata: '{"meta":2}',
          metadataType: "application/json",
          maxAttempts: 7,
          maxDurationInSeconds: 120,
          machinePreset: "large-1x",
          runTags: ["tag-c", "tag-d"],
        },
      ],
      [
        "new tags",
        { payload: '{"create":true}', payloadType: "application/super+json", runTags: ["new-tag"] },
      ],
    ] as const
  ).map(([label, data]) =>
    debounceCase(`rewriteDebouncedRun with ${label}, then the run`, async (store, runId) => {
      await delayedWithBirth(store, runId, DEBOUNCE_DATA as Partial<CreateRunData>);
      const rewritten = await store.rewriteDebouncedRun(runId, { ...data } as never);
      return { rewritten, run: await store.findRun({ id: runId }) };
    })
  ),
  debounceCase("rewriteDebouncedRun of a completed run, then the run", async (store, runId) => {
    await completedRun(store, runId);
    const rewritten = await store.rewriteDebouncedRun(runId, {
      payload: '{"second":true}',
      payloadType: "application/json",
    });
    return { rewritten, run: await store.findRun({ id: runId }) };
  }),
  debounceCase(
    "rewriteDebouncedRun for a run never created",
    (store, runId) =>
      store.rewriteDebouncedRun(runId, { payload: "{}", payloadType: "application/json" }),
    { throws: true }
  ),
  keyCase("createRun keyed, then the run", async (store, runId) => {
    await createdWithBirth(store, runId, keyedData(runId));
    return store.findRun({ id: runId });
  }),
  keyCase("clearIdempotencyKey by id with the run's key, then the key", async (store, runId) => {
    await createdWithBirth(store, runId, keyedData(runId));
    const cleared = await store.clearIdempotencyKey({
      byId: { runId, idempotencyKey: `key_${runId}` },
    });
    return { cleared, key: await keyRead(store, runId) };
  }),
  keyCase("clearIdempotencyKey by id with another key, then the run", async (store, runId) => {
    await createdWithBirth(store, runId, keyedData(runId));
    const cleared = await store.clearIdempotencyKey({
      byId: { runId, idempotencyKey: "key_other" },
    });
    return { cleared, run: await store.findRun({ id: runId }) };
  }),
  keyCase(
    "clearIdempotencyKey by public ids of two keyed runs, one never created and one without the prefix, then the keys",
    async (store, runId) => {
      const first = relatedRunId(runId, 1);
      const second = relatedRunId(runId, 2);
      await relatedRun(store, runId, 1, keyedData(first));
      await relatedRun(store, runId, 2, keyedData(second));
      const cleared = await store.clearIdempotencyKey({
        byFriendlyIds: [
          `run_${first}`,
          `run_${second}`,
          `run_${relatedRunId(runId, 3)}`,
          relatedRunId(runId, 1),
        ],
      });
      return {
        cleared,
        first: await keyRead(store, first),
        second: await keyRead(store, second),
      };
    }
  ),
  keyCase(
    "clearIdempotencyKey by public ids of a run whose key is already removed, then the run",
    async (store, runId) => {
      await createdWithBirth(store, runId);
      const cleared = await store.clearIdempotencyKey({ byFriendlyIds: [`run_${runId}`] });
      return { cleared, run: await store.findRun({ id: runId }) };
    }
  ),
  keyCase(
    "clearIdempotencyKey by id of a completed keyed run, then the key",
    async (store, runId) => {
      await completedRun(store, runId, keyedData(runId));
      const cleared = await store.clearIdempotencyKey({
        byId: { runId, idempotencyKey: `key_${runId}` },
      });
      return { cleared, key: await keyRead(store, runId) };
    }
  ),
  keyCase(
    "clearIdempotencyKey by public ids of a completed keyed run, then the key",
    async (store, runId) => {
      await completedRun(store, runId, keyedData(runId));
      const cleared = await store.clearIdempotencyKey({ byFriendlyIds: [`run_${runId}`] });
      return { cleared, key: await keyRead(store, runId) };
    }
  ),
  keyCase("clearIdempotencyKey by id for a run never created", (store, runId) =>
    store.clearIdempotencyKey({ byId: { runId, idempotencyKey: `key_${runId}` } })
  ),
  keyCase("clearIdempotencyKey by public ids for a run never created", (store, runId) =>
    store.clearIdempotencyKey({ byFriendlyIds: [`run_${runId}`] })
  ),
  spawnedCase("findRun of a grandchild with its parent and root included", async (store, runId) => {
    const { grandchild } = await familyOf(store, runId);
    return store.findRun(
      { id: grandchild },
      { include: { parentTaskRun: true, rootTaskRun: true } }
    );
  }),
  ...(
    [
      ["the run retrieve API's", API_RETRIEVE_RUN_SELECT],
      ["the span presenter's", SPAN_PRESENTER_SELECT],
      ["the run presenter's", RUN_PRESENTER_SELECT],
      ["the metadata update's", UPDATE_METADATA_SELECT],
      ["the target stream route's", TARGET_STREAM_SELECT],
      ["the append stream route's", APPEND_STREAM_SELECT],
      ["the run inspector's", RUN_INSPECTOR_SELECT],
    ] as const
  ).map(([caller, select]) =>
    spawnedCase(`findRun of a child with ${caller} select`, async (store, runId) => {
      const { child } = await familyOf(store, runId);
      return withSortedChildren(await store.findRun({ id: child }, { select }));
    })
  ),
  spawnedCase(
    "findRun of a root with two children, the run retrieve API's select",
    async (store, runId) => {
      await familyOf(store, runId);
      await relatedRun(store, runId, 3, childData(runId, runId, 1));
      return withSortedChildren(
        await store.findRun({ id: runId }, { select: API_RETRIEVE_RUN_SELECT })
      );
    }
  ),
  spawnedCase(
    "findRunsByIds of a child and a grandchild with their parents",
    async (store, runId) => {
      const { child, grandchild } = await familyOf(store, runId);
      return entriesByKey(
        await store.findRunsByIds([child, grandchild], {
          select: { id: true, parentTaskRun: { select: { id: true, depth: true } } },
        })
      );
    }
  ),
  spawnedCase("findRuns by parent run id, newest first, two of three", async (store, runId) => {
    await createdRoot(store, runId);
    for (const [n, time] of [
      [1, "10:00:02.000"],
      [2, "10:00:03.000"],
      [3, "10:00:01.000"],
    ] as const) {
      await relatedRun(store, runId, n, { ...childData(runId, runId, 1), createdAt: at(time) });
    }
    return store.findRuns({
      where: { parentTaskRunId: runId },
      orderBy: { createdAt: "desc" },
      take: 2,
    });
  }),
  spawnedCase("findRuns by parent run id and status", async (store, runId) => {
    await createdRoot(store, runId);
    await relatedRun(store, runId, 1, { ...childData(runId, runId, 1), status: "PENDING" });
    await relatedRun(store, runId, 2, childData(runId, runId, 1));
    return store.findRuns({ where: { parentTaskRunId: runId, status: "PENDING" } });
  }),
  spawnedCase("findRun by parent run id", async (store, runId) => {
    const { child } = await familyOf(store, runId);
    return store.findRun({ parentTaskRunId: child });
  }),
  spawnedCase("findRuns by a parent run id with no child", async (store, runId) => {
    const { grandchild } = await familyOf(store, runId);
    return store.findRuns({ where: { parentTaskRunId: grandchild } });
  }),
  spawnedCase("cancelRun of a root with two children, then the children", async (store, runId) => {
    await createdRoot(store, runId);
    const first = await relatedRun(store, runId, 1, childData(runId, runId, 1));
    const second = await relatedRun(store, runId, 2, childData(runId, runId, 1));
    const cancelled = await store.cancelRun(runId, cancelInput(), { select: CANCEL_RUN_SELECT });
    return {
      cancelled: withSortedChildren(cancelled),
      children: [await store.findRun({ id: first }), await store.findRun({ id: second })],
    };
  }),
  spawnedCase(
    "createFailedRun of a child, then its parent's children and its parent",
    async (store, runId) => {
      await createdRoot(store, runId);
      const failed = relatedRunId(runId, 1);
      await createdFailed(store, runId, failed, childData(runId, runId, 1));
      const parent = await store.findRun(
        { id: runId },
        { select: { id: true, childRuns: { select: { id: true, status: true } } } }
      );
      const child = await store.findRun(
        { id: failed },
        { select: { parentTaskRun: { select: { friendlyId: true } } } }
      );
      return { parent: withSortedChildren(parent), child };
    }
  ),
  batchCase(
    "findRuns by batch id and environment, the batch completion's read",
    async (store, runId) => {
      const batchId = `batch_${runId}`;
      const otherBatchId = `batch_other_${runId}`;
      await createdBatch(store, runId, batchId);
      await relatedRun(store, runId, 1, { batchId });
      await relatedRun(store, runId, 2, { batchId });
      await createdBatch(store, runId, otherBatchId);
      await relatedRun(store, runId, 3, { batchId: otherBatchId });
      return sortedById(await store.findRuns(batchCompletionRead(runId, batchId)));
    }
  ),
  batchCase(
    "findRuns by batch id and environment, a batch with no member",
    async (store, runId) => {
      await createdBatch(store, runId, `batch_${runId}`);
      return store.findRuns(batchCompletionRead(runId, `batch_${runId}`));
    }
  ),
  batchCase(
    "createFailedRun of a batch member, then the batch completion's read",
    async (store, runId) => {
      const batchId = `batch_${runId}`;
      await createdBatch(store, runId, batchId);
      await createdFailed(store, runId, relatedRunId(runId, 1), { batchId });
      return sortedById(await store.findRuns(batchCompletionRead(runId, batchId)));
    }
  ),
  batchCase("findRun by batch id and environment", async (store, runId) => {
    const batchId = `batch_${runId}`;
    await createdBatch(store, runId, batchId);
    await relatedRun(store, runId, 1, { batchId });
    return store.findRun({ batchId, runtimeEnvironmentId: `env_${runId}` });
  }),
];

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe.skipIf(!hasLocalRedisServer())(
  "active run store against the run-ops Postgres store",
  () => {
    let cluster: LocalRedisCluster;
    let client: Cluster;

    beforeAll(async () => {
      ({ cluster, client } = await startActiveRunCluster());
    });

    afterAll(async () => {
      await client?.quit();
      await cluster?.stop();
    });

    for (const differentialCase of DIFFERENTIAL_CASES) {
      // Catches: an answer of the active run store that differs from the run-ops Postgres store's,
      // and a row meant to complete that fails on both stores alike.
      heteroRunOpsPostgresTest(
        `${differentialCase.group}: ${differentialCase.name}`,
        async ({ prisma17 }) => {
          const counterpart = new PostgresRunStore({
            prisma: prisma17 as never,
            readOnlyPrisma: prisma17 as never,
            schemaVariant: "dedicated",
          });
          const store = new ActiveRunStore({ client });
          const runId = generation3RunId();
          const clock = Date.now();
          const expected = await settledRun(() => differentialCase.run(counterpart, runId));
          const actual = await settledRun(() => differentialCase.run(store, runId));
          // Equal errors are not equal answers in a row meant to complete.
          const threw = differentialCase.throws === true;
          expect(expected, "the counterpart's outcome").toMatchObject({ threw });
          expect(actual, "the active run store's outcome").toMatchObject({ threw });
          expect(normalizeDifferentialOutcome(actual.outcome, clock)).toEqual(
            normalizeDifferentialOutcome(expected.outcome, clock)
          );
        }
      );
    }
  }
);
