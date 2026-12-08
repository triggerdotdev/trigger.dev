/**
 * The waits block: a run's block edges and waitpoint connections, held in the run's own slot, and
 * the waitpoint index that lets completion find the runs blocked on a waitpoint by its id.
 *
 * The edges answer as the run-ops Postgres store's `TaskRunWaitpoint` rows and the connections as
 * its `WaitpointRunConnection` rows. This store holds no waitpoint row, so the pending counts
 * answer nothing pending and nothing present, and the router counts the ids on the other stores.
 *
 * The index of a waitpoint is a sorted set in the waitpoint's own slot, every score 0, of the ids
 * of the runs blocked on it. A block adds the run to it before its script writes the edge, so a
 * completion that reads the index after the edge is written always finds the run. A member whose
 * run is held but has no edge on the waitpoint is ignored and kept; a member whose run is not held
 * is removed by the read that finds it.
 */
import { randomUUID } from "node:crypto";
import type { RedisClient } from "@internal/redis";
import type { Prisma } from "@trigger.dev/database";
import { CONNECTED_RUNS_LIMIT } from "../PostgresRunStore.js";
import { MEMORYDB_SHARD_KEY } from "../runOpsStore.js";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { readTarget, type ActiveRunStoreContext, type RunStoreOperations } from "./context.js";
import { ActiveRunStoreUnsupportedError, refuseOperations } from "./errors.js";
import {
  activeRunConnectionsKey,
  activeRunEdgesKey,
  activeRunRecordKey,
  activeRunWaitpointIndexKey,
  activeRunWriteKeys,
} from "./keys.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { WRITE_FRAME_LUA } from "./scripts.js";
import { writeNotSentError } from "./scriptRunner.js";

const BLOCK_EDGES_SCRIPT = "activeRunBlockEdges";
const DELETE_EDGES_SCRIPT = "activeRunDeleteEdges";

/** How many members of a waitpoint index one read of it returns. */
const WAITPOINT_INDEX_PAGE_SIZE = 100;

// ARGV: run id, then `{ edges, waitpointIds }` as JSON: `edges` maps each edge's field to its JSON
// value. Only the absent edges and connections are written, as the counterpart's ON CONFLICT DO
// NOTHING; a block that adds nothing writes nothing.
const BLOCK_EDGES_LUA = `
${WRITE_FRAME_LUA}
local runId = ARGV[1]
local block = cjson.decode(ARGV[2])
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
local edges = {}
for field, value in pairs(block.edges) do
  if redis.call('HEXISTS', edgesKey, field) == 0 then
    edges[#edges + 1] = field
    edges[#edges + 1] = value
  end
end
local connections = {}
for _, waitpointId in ipairs(block.waitpointIds) do
  if redis.call('SISMEMBER', connectionsKey, waitpointId) == 0 then
    connections[#connections + 1] = waitpointId
  end
end
if #edges == 0 and #connections == 0 then return { 'unchanged' } end
removeRunLifetimes()
if #edges > 0 then redis.call('HSET', edgesKey, unpack(edges)) end
if #connections > 0 then redis.call('SADD', connectionsKey, unpack(connections)) end
return { 'blocked', commitRunChange(runId, false) }
`;

// ARGV: run id, then `{ ids }` as JSON: the edge ids to delete, or no `ids` for every edge. The
// connections stay, as the counterpart's delete leaves them.
const DELETE_EDGES_LUA = `
${WRITE_FRAME_LUA}
local runId = ARGV[1]
local wanted = cjson.decode(ARGV[2]).ids
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
local named = nil
if wanted then
  named = {}
  for _, id in ipairs(wanted) do named[id] = true end
end
local fields = redis.call('HGETALL', edgesKey)
local matched = {}
for i = 1, #fields, 2 do
  if named == nil or named[cjson.decode(fields[i + 1]).id] then matched[#matched + 1] = fields[i] end
end
if #matched == 0 then return { 'deleted', 0 } end
removeRunLifetimes()
redis.call('HDEL', edgesKey, unpack(matched))
commitRunChange(runId, false)
return { 'deleted', #matched }
`;

const EDGE_COLUMNS: ReadonlySet<string> = new Set([
  "id",
  "taskRunId",
  "waitpointId",
  "projectId",
  "spanIdToComplete",
  "batchId",
  "batchIndex",
  "createdAt",
  "updatedAt",
]);

// The columns a narrowed select always returns, as the counterpart's dedicated read does.
const ALWAYS_SELECTED = ["id", "waitpointId", "taskRunId"] as const;

type StoredEdge = {
  id: string;
  taskRunId: string;
  waitpointId: string;
  projectId: string;
  spanIdToComplete: string | null;
  batchId: string | null;
  batchIndex: number | null;
  createdAt: number;
  updatedAt: number;
};

type EdgeRow = Record<string, unknown>;

function edgeRow(raw: string): EdgeRow {
  const edge = JSON.parse(raw) as StoredEdge;
  return { ...edge, createdAt: new Date(edge.createdAt), updatedAt: new Date(edge.updatedAt) };
}

// A string, or `{ equals: string }`; undefined for any other condition.
function stringCondition(condition: unknown): string | undefined {
  if (typeof condition === "string") return condition;
  if (
    typeof condition === "object" &&
    condition !== null &&
    Object.keys(condition).length === 1 &&
    typeof (condition as { equals?: unknown }).equals === "string"
  ) {
    return (condition as { equals: string }).equals;
  }
  return undefined;
}

// The keys of an argument object whose value is not undefined, as Prisma reads them.
function definedEntries(value: object): Array<[string, unknown]> {
  return Object.entries(value).filter(([, item]) => item !== undefined);
}

type EdgeRead = {
  by: "taskRunId" | "waitpointId";
  id: string;
  descending: boolean;
  take?: number;
  select?: Set<string>;
};

// The read a `findManyTaskRunWaitpoints` call asks for, or ActiveRunStoreUnsupportedError naming
// the first key this store does not serve, before any command.
function edgeReadOf(args: Record<string, unknown>): EdgeRead {
  const refuse = (detail: string) =>
    new ActiveRunStoreUnsupportedError("findManyTaskRunWaitpoints", detail);
  const fields = new Map(definedEntries(args));
  for (const key of fields.keys()) {
    if (!["where", "select", "orderBy", "take"].includes(key)) throw refuse(key);
  }
  const where = fields.get("where");
  const conditions = typeof where === "object" && where !== null ? definedEntries(where) : [];
  if (conditions.length !== 1) throw refuse("where");
  const [by, condition] = conditions[0];
  const id = stringCondition(condition);
  if ((by !== "taskRunId" && by !== "waitpointId") || id === undefined) throw refuse("where");

  let descending = false;
  if (fields.has("orderBy")) {
    const orderBy = fields.get("orderBy");
    const order =
      typeof orderBy === "object" && orderBy !== null && !Array.isArray(orderBy)
        ? definedEntries(orderBy)
        : [];
    if (
      order.length !== 1 ||
      order[0][0] !== "taskRunId" ||
      (order[0][1] !== "asc" && order[0][1] !== "desc")
    ) {
      throw refuse("orderBy");
    }
    descending = order[0][1] === "desc";
  }

  let take: number | undefined;
  if (fields.has("take")) {
    take = fields.get("take") as number;
    if (by !== "waitpointId" || !Number.isInteger(take) || take <= 0) throw refuse("take");
  }

  let select: Set<string> | undefined;
  if (fields.has("select")) {
    const projection = fields.get("select");
    if (typeof projection !== "object" || projection === null) throw refuse("select");
    select = new Set<string>(ALWAYS_SELECTED);
    for (const [column, wanted] of definedEntries(projection)) {
      if (!EDGE_COLUMNS.has(column)) throw refuse(`select.${column}`);
      if (wanted === true) select.add(column);
    }
  }
  return { by, id, descending, take, select };
}

function projectEdge(row: EdgeRow, select: Set<string> | undefined): EdgeRow {
  if (!select) return row;
  return Object.fromEntries(Object.entries(row).filter(([column]) => select.has(column)));
}

// The run a `deleteManyTaskRunWaitpoints` call names, with the edge ids it names (none for every
// edge), or ActiveRunStoreUnsupportedError before any command.
function edgeDeleteOf(args: Prisma.TaskRunWaitpointDeleteManyArgs): {
  runId: string;
  ids?: string[];
} {
  const refuse = () => new ActiveRunStoreUnsupportedError("deleteManyTaskRunWaitpoints", "where");
  const where = args?.where;
  if (typeof where !== "object" || where === null) throw refuse();
  const conditions = new Map(definedEntries(where));
  const runId = stringCondition(conditions.get("taskRunId"));
  if (runId === undefined) throw refuse();
  conditions.delete("taskRunId");
  if (conditions.size === 0) return { runId };
  const idCondition = conditions.get("id");
  if (conditions.size !== 1 || typeof idCondition !== "object" || idCondition === null) {
    throw refuse();
  }
  const idEntries = definedEntries(idCondition);
  const list = idEntries.length === 1 && idEntries[0][0] === "in" ? idEntries[0][1] : undefined;
  if (!Array.isArray(list) || !list.every((id) => typeof id === "string")) throw refuse();
  return { runId, ids: list };
}

/**
 * Removes the run from the index of every waitpoint in its connections. Safe to repeat. The overlap
 * calls it as its first step.
 */
export async function removeWaitpointIndexEntries(
  context: ActiveRunStoreContext,
  runId: string
): Promise<void> {
  const waitpointIds = await context.client.smembers(activeRunConnectionsKey(runId));
  await Promise.all(
    waitpointIds.map((waitpointId) =>
      context.client.zrem(activeRunWaitpointIndexKey(waitpointId), runId)
    )
  );
}

export function waitsOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  | "blockRunWithWaitpointEdges"
  | "findManyTaskRunWaitpoints"
  | "deleteManyTaskRunWaitpoints"
  | "findWaitpointConnectedRunIds"
  | "countPendingWaitpoints"
  | "countPendingWaitpointsWithPresence"
  | "getWaitpointKeyScope"
  | "getWaitpointKeyScopes"
  | "runInWaitpointKeyTransaction"
> {
  context.runner.define(BLOCK_EDGES_SCRIPT, BLOCK_EDGES_LUA);
  context.runner.define(DELETE_EDGES_SCRIPT, DELETE_EDGES_LUA);

  // Each page of the index of `waitpointId` in turn, in byte order (reversed when `descending`),
  // until `visit` answers true or the index has no more members.
  async function walkIndex(
    waitpointId: string,
    operation: string,
    redis: RedisClient,
    descending: boolean,
    visit: (page: string[]) => Promise<boolean>
  ): Promise<void> {
    const indexKey = activeRunWaitpointIndexKey(waitpointId);
    let last: string | undefined;
    for (;;) {
      const page = await context.runner.read(
        waitpointId,
        operation,
        () =>
          descending
            ? redis.zrevrangebylex(
                indexKey,
                last === undefined ? "+" : `(${last}`,
                "-",
                "LIMIT",
                0,
                WAITPOINT_INDEX_PAGE_SIZE
              )
            : redis.zrangebylex(
                indexKey,
                last === undefined ? "-" : `(${last}`,
                "+",
                "LIMIT",
                0,
                WAITPOINT_INDEX_PAGE_SIZE
              ),
        redis
      );
      if (page.length === 0 || (await visit(page))) return;
      if (page.length < WAITPOINT_INDEX_PAGE_SIZE) return;
      last = page[page.length - 1];
    }
  }

  // A member with nothing on the waitpoint: kept while its run is held (its edge may be on its
  // way), removed once the run is not held, confirmed on the primary when the read was a replica's.
  async function settleMember(
    waitpointId: string,
    runId: string,
    operation: string,
    target: ReturnType<typeof readTarget>
  ): Promise<void> {
    const recordKey = activeRunRecordKey(runId);
    const held = await context.runner.read(
      runId,
      operation,
      () => target.redis.exists(recordKey),
      target.redis
    );
    if (held) return;
    if (target.readFrom === "replica" && target.redis !== context.client) {
      const onPrimary = await context.runner.read(runId, operation, () =>
        context.client.exists(recordKey)
      );
      if (onPrimary) return;
    }
    try {
      await context.client.zrem(activeRunWaitpointIndexKey(waitpointId), runId);
    } catch (error) {
      context.logger.warn("ActiveRunStore could not remove a waitpoint index member", {
        operation,
        waitpointId,
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function readRunEdges(read: EdgeRead, client: unknown): Promise<EdgeRow[]> {
    const operation = "findManyTaskRunWaitpoints";
    const target = readTarget(context, client);
    const runId = read.id;
    const hash = await context.runner.read(
      runId,
      operation,
      () => target.redis.hgetall(activeRunEdgesKey(runId)),
      target.redis
    );
    const raws = Object.values(hash);
    if (raws.length === 0) {
      const held = await context.runner.read(
        runId,
        operation,
        () => target.redis.exists(activeRunRecordKey(runId)),
        target.redis
      );
      if (!held) {
        return answerNotHeld(context, {
          runIds: [runId],
          operation,
          readFrom: target.readFrom,
          answer: [],
        });
      }
    }
    return raws.map((raw) => projectEdge(edgeRow(raw), read.select));
  }

  async function readWaitpointEdges(read: EdgeRead, client: unknown): Promise<EdgeRow[]> {
    const operation = "findManyTaskRunWaitpoints";
    const target = readTarget(context, client);
    const waitpointId = read.id;
    const rows: EdgeRow[] = [];
    const enough = () => read.take !== undefined && rows.length >= read.take;
    await walkIndex(waitpointId, operation, target.redis, read.descending, async (page) => {
      const hashes = await Promise.all(
        page.map((runId) =>
          context.runner.read(
            runId,
            operation,
            () => target.redis.hgetall(activeRunEdgesKey(runId)),
            target.redis
          )
        )
      );
      for (let i = 0; i < page.length && !enough(); i++) {
        const edges = Object.values(hashes[i])
          .map(edgeRow)
          .filter((row) => row.waitpointId === waitpointId);
        if (edges.length === 0) {
          await settleMember(waitpointId, page[i], operation, target);
          continue;
        }
        rows.push(...edges.map((row) => projectEdge(row, read.select)));
      }
      return enough();
    });
    return read.take === undefined ? rows : rows.slice(0, read.take);
  }

  const findManyTaskRunWaitpoints = async (args: Record<string, unknown>, client?: unknown) => {
    const read = edgeReadOf(args);
    return read.by === "taskRunId" ? readRunEdges(read, client) : readWaitpointEdges(read, client);
  };

  const findWaitpointConnectedRunIds = async (waitpointId: string, client?: unknown) => {
    const operation = "findWaitpointConnectedRunIds";
    const target = readTarget(context, client);
    const runIds: string[] = [];
    await walkIndex(waitpointId, operation, target.redis, false, async (page) => {
      const connected = await Promise.all(
        page.map((runId) =>
          context.runner.read(
            runId,
            operation,
            () => target.redis.sismember(activeRunConnectionsKey(runId), waitpointId),
            target.redis
          )
        )
      );
      for (let i = 0; i < page.length && runIds.length < CONNECTED_RUNS_LIMIT; i++) {
        if (connected[i]) runIds.push(page[i]);
        else await settleMember(waitpointId, page[i], operation, target);
      }
      return runIds.length >= CONNECTED_RUNS_LIMIT;
    });
    return runIds;
  };

  const blockRunWithWaitpointEdges = async (params: {
    runId: string;
    waitpointIds: string[];
    projectId: string;
    spanIdToComplete?: string;
    batchId?: string;
    batchIndex?: number;
  }): Promise<void> => {
    const { runId, projectId } = params;
    if (params.waitpointIds.length === 0) return;
    const waitpointIds = [...new Set(params.waitpointIds)];

    // The index writes can be a process's first command: wait for the connection first. Nothing
    // is sent when it is not ready, so the block certainly did not apply.
    if (context.beforeCommand) {
      try {
        await context.beforeCommand("write");
      } catch (rejection) {
        const error = writeNotSentError(runId, "activeRunWaitpointIndex not sent", rejection);
        context.metrics?.recordWriteRefused(error.refusal);
        throw error;
      }
    }

    // The index first, each in its own slot: a completion that finds the edge then finds the run.
    const indexed = await Promise.allSettled(
      waitpointIds.map((waitpointId) =>
        context.client.zadd(activeRunWaitpointIndexKey(waitpointId), "NX", 0, runId)
      )
    );
    const failed = indexed.find((result) => result.status === "rejected");
    if (failed) {
      throw new SnapshotWriteUnavailableError(runId, "activeRunWaitpointIndex failed", {
        cause: (failed as PromiseRejectedResult).reason,
        phase: "finalize",
      });
    }

    const now = Date.now();
    const batchIndex = params.batchIndex ?? null;
    const edges: Record<string, string> = {};
    for (const waitpointId of waitpointIds) {
      const edge: StoredEdge = {
        id: randomUUID(),
        taskRunId: runId,
        waitpointId,
        projectId,
        spanIdToComplete: params.spanIdToComplete ?? null,
        batchId: params.batchId ?? null,
        batchIndex,
        createdAt: now,
        updatedAt: now,
      };
      edges[`${waitpointId}:${batchIndex ?? ""}`] = JSON.stringify(edge);
    }
    const reply = (await context.runner.write(
      runId,
      BLOCK_EDGES_SCRIPT,
      activeRunWriteKeys(runId),
      [runId, JSON.stringify({ edges, waitpointIds })]
    )) as string[];
    switch (reply[0]) {
      case "blocked":
      case "unchanged":
        return;
      case "notHeld":
        return answerNotHeld(context, {
          runIds: [runId],
          operation: "blockRunWithWaitpointEdges",
          readFrom: "primary",
          answer: undefined,
        });
      default:
        throw new Error(`blockRunWithWaitpointEdges: unexpected reply from ${BLOCK_EDGES_SCRIPT}`);
    }
  };

  const deleteManyTaskRunWaitpoints = async (args: Prisma.TaskRunWaitpointDeleteManyArgs) => {
    const { runId, ids } = edgeDeleteOf(args);
    const reply = (await context.runner.write(
      runId,
      DELETE_EDGES_SCRIPT,
      activeRunWriteKeys(runId),
      [runId, JSON.stringify(ids === undefined ? {} : { ids })]
    )) as [string, number];
    switch (reply[0]) {
      case "deleted":
        return { count: reply[1] };
      case "notHeld":
        return answerNotHeld(context, {
          runIds: [runId],
          operation: "deleteManyTaskRunWaitpoints",
          readFrom: "primary",
          answer: { count: 0 },
        });
      default:
        throw new Error(
          `deleteManyTaskRunWaitpoints: unexpected reply from ${DELETE_EDGES_SCRIPT}`
        );
    }
  };

  // This store holds no waitpoint row: nothing pending, nothing present.
  const countPendingWaitpoints = async () => 0;
  const countPendingWaitpointsWithPresence = async () => ({
    pendingIds: [] as string[],
    presentIds: [] as string[],
  });

  const scope = `shard:${MEMORYDB_SHARD_KEY}`;

  return {
    blockRunWithWaitpointEdges,
    findManyTaskRunWaitpoints:
      findManyTaskRunWaitpoints as unknown as RunStoreOperations["findManyTaskRunWaitpoints"],
    deleteManyTaskRunWaitpoints,
    findWaitpointConnectedRunIds,
    countPendingWaitpoints,
    countPendingWaitpointsWithPresence,
    getWaitpointKeyScope: () => scope,
    getWaitpointKeyScopes: () => [scope],
    // A caller that reached it would take a Postgres lock for a run this store holds.
    ...refuseOperations(["runInWaitpointKeyTransaction"]),
  };
}
