import { resolveShard } from "@trigger.dev/core/v3/isomorphic";
import type { ClearIdempotencyKeyInput } from "../types.js";
import { MEMORYDB_SHARD_KEY } from "../runOpsStore.js";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { answerNotHeld } from "./notHeldAnswer.js";

const FRIENDLY_ID_PREFIX = "run_";

/**
 * A run's idempotency-key columns. A clear by run id, or by public run ids, is one commit script
 * per run, the run-ops Postgres store's `updateMany`, answered with its count, so each reads back
 * none of the record. `tx` is not read.
 *
 * There is no look-up by key: a clear by (environment, task, key) and `findRunsByIdempotencyKeys`
 * answer "none" with no command, for every input. The idempotency project decides key uniqueness
 * and resolves a key to run ids; this store keeps no record by key.
 */
export function idempotencyKeyFieldsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "clearIdempotencyKey" | "findRunsByIdempotencyKeys"> {
  defineActiveRunWrite(context.runner);

  // Only while the run still holds that key; the key and its expiry are removed.
  async function clearById(runId: string, idempotencyKey: string): Promise<{ count: number }> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "clearIdempotencyKey",
      record: { idempotencyKey: null, idempotencyKeyExpiresAt: null },
      condition: { idempotencyKey },
      returning: [],
    });
    if (result.outcome === "conditionFailed") return { count: 0 };
    if (result.outcome === "notHeld") {
      return answerNotHeld(context, {
        runIds: [runId],
        operation: "clearIdempotencyKey",
        readFrom: "primary",
        answer: { count: 0 },
      });
    }
    writtenActiveRunRow(context, result, runId, "clearIdempotencyKey");
    return { count: 1 };
  }

  // The key only, its expiry kept, as the counterpart's clear by public ids. An element without the
  // prefix, or not of the MemoryDB shape, names no run this store can hold and is dropped before any
  // command. One write per distinct id, all at once, each in its own slot: the only caller by public
  // ids sends at most one id per item of a batch, so the writes are bounded by the batch's item
  // limit. A held run is counted even when its key is already removed, as `updateMany` counts every
  // row it matches.
  async function clearByFriendlyIds(friendlyIds: string[]): Promise<{ count: number }> {
    const runIds = [...new Set(friendlyIds)]
      .filter((id) => id.startsWith(FRIENDLY_ID_PREFIX))
      .map((id) => id.slice(FRIENDLY_ID_PREFIX.length))
      .filter((id) => resolveShard(id) === MEMORYDB_SHARD_KEY);
    const results = await Promise.all(
      runIds.map((runId) =>
        writeActiveRun(context, {
          runId,
          operation: "clearIdempotencyKey",
          record: { idempotencyKey: null },
          returning: [],
        })
      )
    );
    const notHeld: string[] = [];
    let count = 0;
    results.forEach((result, i) => {
      if (result.outcome === "notHeld") {
        notHeld.push(runIds[i]);
        return;
      }
      writtenActiveRunRow(context, result, runIds[i], "clearIdempotencyKey");
      count += 1;
    });
    return answerNotHeld(context, {
      runIds: notHeld,
      operation: "clearIdempotencyKey",
      readFrom: "primary",
      answer: { count },
      heldResult: { count },
    });
  }

  async function clearIdempotencyKey(params: ClearIdempotencyKeyInput): Promise<{ count: number }> {
    if (params.byId) return clearById(params.byId.runId, params.byId.idempotencyKey);
    if (params.byFriendlyIds) return clearByFriendlyIds(params.byFriendlyIds);
    return { count: 0 };
  }

  return {
    clearIdempotencyKey,
    findRunsByIdempotencyKeys: async () => [],
  };
}
