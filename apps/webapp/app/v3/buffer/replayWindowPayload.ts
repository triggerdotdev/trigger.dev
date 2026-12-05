import {
  BUFFER_ENVELOPE_PACKET_TYPE,
  conditionallyImportPacket,
  type IOPacket,
  RunAnnotations,
} from "@trigger.dev/core/v3";
import { ServiceValidationError } from "../services/common.server";

type ReplayWindow = {
  /** Items in the window, when known (from the run's buffer annotation). */
  itemCount?: number;
  /**
   * Whether the replay dialog can edit the items. Not when the envelope was offloaded to the
   * object store, or when any item was stored on its own: the editor would only see references.
   */
  editable: boolean;
};

/**
 * A run's buffer annotation, or undefined. Parses only that field: `RunAnnotations.partial()`
 * rebuilt the schema on every call, about 0.1ms per run read.
 */
export function bufferAnnotation(annotations: unknown) {
  return RunAnnotations.shape.buffer.parse((annotations as { buffer?: unknown } | null)?.buffer);
}

type BufferAnnotation = NonNullable<ReturnType<typeof bufferAnnotation>>;

/**
 * Whether the dashboard shows a run as buffered: a run of a buffered task made from a window, or a
 * replay of one. These are the runs whose trace gets the buffered icon (`customIcon`), so the run
 * header agrees with the trace. A `tasks.trigger()` run has no buffer annotation: a plain run.
 */
export function isBufferedWindowRun(annotations: RunAnnotations | undefined): boolean {
  return annotations?.taskKind === "BUFFERED" && annotations.buffer !== undefined;
}

/**
 * How a buffered task's window run replays, or undefined for any other run: as a run of the whole
 * array (not a new item to buffer), with the payload left as an envelope. An edited payload is the
 * JSON array of the items (see `prettyPrintPacket`) and becomes an envelope again. An offloaded
 * envelope stays a store reference (no client here to import it): the worker imports it and reads
 * the envelope as for the source run.
 */
export async function windowReplay(
  run: { payload: string; payloadType: string; annotations: unknown },
  override: { payload?: string; payloadType?: "application/json" | "application/super+json" }
): Promise<{ payload: IOPacket; annotation?: BufferAnnotation } | undefined> {
  const source = bufferAnnotation(run.annotations);
  if (!source && run.payloadType !== BUFFER_ENVELOPE_PACKET_TYPE) return undefined;

  let payload: IOPacket;
  if (override.payload !== undefined) {
    payload = {
      data: await arrayToBufferEnvelope(override.payload, override.payloadType),
      dataType: BUFFER_ENVELOPE_PACKET_TYPE,
    };
  } else {
    const packet = await conditionallyImportPacket({
      data: run.payload,
      dataType: run.payloadType,
    });
    payload =
      packet.dataType === "application/store"
        ? packet
        : { data: packet.data, dataType: BUFFER_ENVELOPE_PACKET_TYPE };
  }
  return { payload, annotation: replayBufferAnnotation(source, payload) };
}

/**
 * The buffer annotation a window run's replay is created with. `itemCount` comes from the replay's
 * envelope, since an edited replay can hold a different number of items. A window that failed
 * before its run was created has no annotation: the replay, a run of its items triggered at once,
 * gets one closed "direct" now. Without it, a replay whose envelope is offloaded would no longer
 * read as a window. Falls back to the source's annotation when the envelope is a store reference
 * and can't be counted here.
 */
function replayBufferAnnotation(
  source: BufferAnnotation | undefined,
  payload: { data?: string; dataType: string },
  now = Date.now()
): BufferAnnotation | undefined {
  const itemCount =
    payload.dataType === BUFFER_ENVELOPE_PACKET_TYPE ? countItems(payload.data) : undefined;
  if (itemCount === undefined) return source;
  return source
    ? { ...source, itemCount }
    : { itemCount, closeReason: "direct", firstItemAt: now, closedAt: now };
}

// superjson refuses reserved keys, and both serializers overflow on deep nesting.
const UNSERIALIZABLE_ITEMS =
  "Payload could not be serialized: it is too deeply nested or uses a reserved key (constructor, prototype, __proto__)";

/**
 * The edited array of a window's items as an envelope. The SDK's `runs.replay` sends it as
 * superjson, one packet per item keeps that. The dashboard sends the JSON it showed, so each item
 * becomes a plain JSON packet: types JSON doesn't have, like Date, arrive in their JSON form. An
 * unchanged window isn't sent at all and keeps its packets (see `windowReplay`).
 */
async function arrayToBufferEnvelope(
  stringifiedItems: string,
  payloadType: "application/json" | "application/super+json" | undefined
): Promise<string> {
  const superjson =
    payloadType === "application/super+json" ? await import("superjson") : undefined;
  let items: unknown;
  try {
    items = superjson ? superjson.parse(stringifiedItems) : JSON.parse(stringifiedItems);
  } catch (error) {
    if (error instanceof RangeError) throw new ServiceValidationError(UNSERIALIZABLE_ITEMS, 400);
    items = undefined;
  }
  if (!Array.isArray(items)) {
    throw new ServiceValidationError("A buffered task's run replays with an array of items");
  }
  try {
    return JSON.stringify({
      items: items.map((item) =>
        superjson
          ? { data: superjson.stringify(item), dataType: "application/super+json" }
          : { data: JSON.stringify(item), dataType: "application/json" }
      ),
    });
  } catch {
    throw new ServiceValidationError(UNSERIALIZABLE_ITEMS, 400);
  }
}

function countItems(envelope: string | undefined): number | undefined {
  try {
    const items = (JSON.parse(envelope ?? "") as { items?: unknown } | null)?.items;
    return Array.isArray(items) ? items.length : undefined;
  } catch {
    return undefined;
  }
}

/** How the replay dialog treats a buffered task's run, or undefined for any other run. */
export function replayWindowPayload(run: {
  payload: string;
  payloadType: string;
  annotations: unknown;
}): ReplayWindow | undefined {
  const buffer = bufferAnnotation(run.annotations);
  const isEnvelope = run.payloadType === BUFFER_ENVELOPE_PACKET_TYPE;
  if (!buffer && !isEnvelope) return undefined;

  return {
    itemCount: buffer?.itemCount,
    editable: isEnvelope && !hasStoredItem(run.payload),
  };
}

function hasStoredItem(envelope: string): boolean {
  try {
    const parsed = JSON.parse(envelope) as { items?: Array<{ dataType?: string }> } | null;
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return items.some((item) => item?.dataType === "application/store");
  } catch {
    return true;
  }
}
