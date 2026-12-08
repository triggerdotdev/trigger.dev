/**
 * The marker block: the run's sticky `waitpointsOnStore` annotation, as the run-ops Postgres store's
 * `markRunWaitpointsOnStore` writes it, in a script of its own on the write frame.
 */
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { activeRunWriteKeys } from "./keys.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { encodeActiveRunRecord } from "./record.js";
import { WRITE_FRAME_LUA } from "./scripts.js";

const MARK_WAITPOINTS_SCRIPT = "activeRunMarkWaitpointsOnStore";

// ARGV: run id, the encoded `updatedAt`. A run already marked (its annotations an object whose last
// `waitpointsOnStore` key is `true`, as `hasStoreWaitpoints` reads it) writes nothing. Otherwise the
// marker is spliced into the stored text, not re-encoded, so no other value changes: annotations
// that are absent, not an object or `{}` become the marker alone (the counterpart's `CASE ... ELSE
// '{}'`), and an object gains the key at its end, which overrides an earlier one as `||` does.
const MARK_WAITPOINTS_LUA = `
${WRITE_FRAME_LUA}
local runId, updatedAt = ARGV[1], ARGV[2]
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
local annotations = redis.call('HGET', recordKey, 'annotations')
local isObject = annotations and string.sub(annotations, 1, 1) == '{'
if isObject and cjson.decode(annotations).waitpointsOnStore == true then
  return { 'unchanged' }
end
local marked = '{"waitpointsOnStore":true}'
if isObject and annotations ~= '{}' then
  marked = string.sub(annotations, 1, #annotations - 1) .. ',"waitpointsOnStore":true}'
end
removeRunLifetimes()
redis.call('HSET', recordKey, 'annotations', marked, 'updatedAt', updatedAt)
return { 'marked', commitRunChange(runId, false) }
`;

export function waitpointsMarkerOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "markRunWaitpointsOnStore"> {
  context.runner.define(MARK_WAITPOINTS_SCRIPT, MARK_WAITPOINTS_LUA);

  // `updatedAt` is the process's clock, as every write of this store, where the counterpart's is the
  // database's.
  async function markRunWaitpointsOnStore(runId: string): Promise<void> {
    const { set } = encodeActiveRunRecord({ updatedAt: new Date() });
    const reply = (await context.runner.write(
      runId,
      MARK_WAITPOINTS_SCRIPT,
      activeRunWriteKeys(runId),
      [runId, set[1]]
    )) as unknown[];
    if (reply[0] === "notHeld") {
      answerNotHeld(context, {
        runIds: [runId],
        operation: "markRunWaitpointsOnStore",
        readFrom: "primary",
        answer: undefined,
        throwsWhenMissing: true,
      });
    }
  }

  return { markRunWaitpointsOnStore };
}
