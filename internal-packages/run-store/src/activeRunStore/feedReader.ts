/**
 * The ClickHouse feed's one read of a run this store holds (see `ActiveRunFeedRead` in
 * `clickhouseFeed.ts`): the run's pending change hash and its record, read in one script in the
 * run's slot, on the primary. The record is read only when a change is pending, and its `payload`
 * only when that change is a create: only an insert row carries the payload, so for any other
 * change `run.payload` is `null`.
 */
import {
  parsePendingChange,
  pendingChangeKey,
  type ActiveRunFeedRead,
  type ActiveRunFeedReader,
} from "../clickhouseFeed.js";
import type { ActiveRunStoreContext } from "./context.js";
import { activeRunRecordKey } from "./keys.js";
import { decodeActiveRunRecord } from "./record.js";

const READ_FOR_FEED_SCRIPT = "activeRunReadForFeedPendingFirst";

// KEYS: the run's record, then its pending change hash; both in the run's slot. Reply: the
// record's field-value list, then the pending hash's HGETALL list. With no pending change the
// record is not read and comes back empty; when the change is not a create (`create` is not "1"),
// the record comes back without its `payload` field, which the script never reads. Reads only.
const READ_FOR_FEED_LUA = `
local pending = redis.call('HGETALL', KEYS[2])
if #pending == 0 then return { {}, pending } end
for i = 1, #pending, 2 do
  if pending[i] == 'create' and pending[i + 1] == '1' then
    return { redis.call('HGETALL', KEYS[1]), pending }
  end
end
local names = {}
for _, name in ipairs(redis.call('HKEYS', KEYS[1])) do
  if name ~= 'payload' then names[#names + 1] = name end
end
if #names == 0 then return { {}, pending } end
local values = redis.call('HMGET', KEYS[1], unpack(names))
local record = {}
for i, name in ipairs(names) do
  record[#record + 1] = name
  record[#record + 1] = values[i]
end
return { record, pending }
`;

type ScriptSender = (...args: Array<string | number>) => Promise<unknown>;

function hashOf(fields: string[]): Record<string, string> {
  const hash: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    hash[fields[i]] = fields[i + 1];
  }
  return hash;
}

export function feedReaderOperations(context: ActiveRunStoreContext): ActiveRunFeedReader {
  context.runner.define(READ_FOR_FEED_SCRIPT, READ_FOR_FEED_LUA);

  async function readRunForFeed(runId: string): Promise<ActiveRunFeedRead> {
    const commands = context.client as unknown as Record<string, ScriptSender>;
    const [record, pendingFields] = (await context.runner.read(runId, "readRunForFeed", () =>
      commands[READ_FOR_FEED_SCRIPT](2, activeRunRecordKey(runId), pendingChangeKey(runId))
    )) as [string[], string[]];
    const pending = parsePendingChange(pendingFields);
    if (!pending) return { kind: "noPendingChange" };
    if (record.length === 0) return { kind: "noRun", pending };
    return { kind: "pending", run: decodeActiveRunRecord(hashOf(record)), pending };
  }

  return { readRunForFeed };
}
