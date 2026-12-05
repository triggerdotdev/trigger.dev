import type { BufferRequestBody, BufferConfig, IOPacket } from "@trigger.dev/core/v3";
import { parseNaturalLanguageDurationInMs } from "@trigger.dev/core/v3/isomorphic";
import { z } from "zod";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { stringifyPayload } from "~/runEngine/concerns/payloads.server";
import { ServiceValidationError } from "../services/common.server";
import { BufferHeldTotals } from "./bufferHeld.server";
import { IngestForwarder, type IngestForwardResult } from "./bufferForward.server";
import { getBufferIngest } from "./bufferIngest.server";
import { BufferResponseError, bufferUnavailableError, getBufferStore } from "./bufferStore.server";
import { itemBytes, MAX_ITEM_BYTES } from "./bufferItem.server";
import { IDEMPOTENCY_HORIZON_MS } from "./bufferDedupe.server";
import { assertBufferStoreSupported } from "./bufferStoreCheck.server";
import { logRepeated } from "./bufferLog.server";
import { bufferMetrics, observeBufferIngest } from "./bufferMetrics.server";
import { limitBufferIngest } from "./bufferRateLimit.server";

const MAX_TAGS_PER_ITEM = 10;

/** Run-level options make no sense when many items share one run. */
const REJECTED_OPTIONS = [
  "metadata",
  "delay",
  "debounce",
  "ttl",
  "priority",
  "queue",
  "concurrencyKey",
  "machine",
  "maxDuration",
  "maxAttempts",
  "version",
  "resumeParentOnCompletion",
] as const;

/** An item that passed auth and validation, as an API server hands it to the ingestor. */
export const IncomingBufferItem = z.object({
  envId: z.string(),
  task: z.string(),
  bufferKey: z.string(),
  region: z.string().optional(),
  data: z.string().optional(),
  dataType: z.string(),
  idem: z.string().optional(),
  idemTtlMs: z.number().int().optional(),
  rid: z.string().optional(),
  tags: z.array(z.string()).optional(),
  test: z.boolean().optional(),
  maxItems: z.number().int(),
  maxDelayMs: z.number().int(),
});
export type IncomingBufferItem = z.infer<typeof IncomingBufferItem>;

export const BUFFER_INGEST_SECRET_HEADER = "x-buffer-ingest-secret";

/** Over the environment's buffered item rate or held caps: a 429 carrying `x-ratelimit-*` headers. */
export class BufferRateLimitError extends BufferResponseError {
  constructor(
    headers: Record<string, string>,
    message = "This environment is adding buffered items faster than its rate limit allows. " +
      "Retry after the time in x-ratelimit-reset, or spread the items out."
  ) {
    super(message, 429, headers);
  }
}

/** How long a caller over a held cap is told to wait before retrying. */
const HELD_CAP_RETRY_MS = 5_000;

const heldTotals = () =>
  singleton("bufferHeldTotals", () => {
    const totals = new BufferHeldTotals(getBufferStore());
    observeBufferIngest(() => ({
      pendingItems: getBufferIngest().pendingItems,
      heldCapRatio: totals.capRatio(),
    }));
    return totals;
  });

/** One item of a buffer request: the payload and its per-item options. */
type BufferedTriggerItem = BufferRequestBody["items"][number];

/** The most items one buffer request takes. */
const MAX_BUFFERED_BATCH_ITEMS = 1_000;

/**
 * Adds items to a buffered task, in order. Resolves once every item is in the object store; the
 * consumer puts them in windows and triggers each window's run later. With
 * `BUFFERED_TASKS_ROLE=api` the items are forwarded to the ingest service, which does the write.
 */
const MIN_BUFFER_DELAY_MS = 1_000;
const MAX_BUFFER_DELAY_MS = 15 * 60 * 1_000;

export async function bufferItems({
  taskId,
  environment,
  items,
  config,
}: {
  taskId: string;
  environment: AuthenticatedEnvironment;
  items: BufferedTriggerItem[];
  config: BufferConfig;
}): Promise<void> {
  if (items.length === 0) return;
  if (items.length > MAX_BUFFERED_BATCH_ITEMS) {
    throw new ServiceValidationError(
      `A buffer request takes up to ${MAX_BUFFERED_BATCH_ITEMS.toLocaleString("en-US")} items, got ${items.length.toLocaleString("en-US")}. Split the items over several requests.`,
      400
    );
  }

  const maxDelayMs = parseNaturalLanguageDurationInMs(config.maxDelay);
  // The SDK checks this range too, but the config comes from the deployed manifest: a longer
  // delay would keep the items in the store that long, past the environment's deletion.
  if (!maxDelayMs || maxDelayMs < MIN_BUFFER_DELAY_MS || maxDelayMs > MAX_BUFFER_DELAY_MS) {
    throw new ServiceValidationError(
      `Task "${taskId}" has an invalid buffer maxDelay ("${config.maxDelay}"). Set a duration ` +
        `from 1s to 15m like "5s" or "10m" and deploy again.`
    );
  }

  const incoming = items.map((item, index): IncomingBufferItem => {
    const options = (item.options ?? {}) as NonNullable<BufferedTriggerItem["options"]> &
      Record<string, unknown>;
    const where = items.length > 1 ? `item ${index}: ` : "";
    const rejected = REJECTED_OPTIONS.filter((name) => options[name] !== undefined);
    if (rejected.length > 0) {
      throw new ServiceValidationError(
        `${where}"${taskId}" is a buffered task: many items share one run, so ` +
          `${rejected.join(", ")} can't be set per trigger. Set them on the task, and use ` +
          `bufferKey to split windows.`,
        400
      );
    }
    const tags = typeof options.tags === "string" ? [options.tags] : options.tags;
    if ((tags?.length ?? 0) > MAX_TAGS_PER_ITEM) {
      throw new ServiceValidationError(
        `${where}an item can have up to ${MAX_TAGS_PER_ITEM} tags, got ${tags!.length}.`,
        400
      );
    }

    const packet = itemPacket(item.payload, options.payloadType, where);

    return {
      envId: environment.id,
      task: taskId,
      bufferKey: options.bufferKey ?? "",
      region: options.region || undefined,
      data: packet.data,
      dataType: packet.dataType,
      idem: options.idempotencyKey,
      idemTtlMs: options.idempotencyKey ? idempotencyTtlMs(options.idempotencyKeyTTL) : undefined,
      rid: options.requestId,
      tags,
      test: options.test === true || undefined,
      maxItems: config.maxItems,
      maxDelayMs,
    };
  });

  const limit = await limitBufferIngest(environment, items.length);
  if (!limit.success) {
    bufferMetrics.itemsRefused.add(items.length, { reason: "rate_limit" });
    throw new BufferRateLimitError({
      "x-ratelimit-limit": String(limit.limit),
      "x-ratelimit-remaining": String(Math.max(0, limit.remaining)),
      "x-ratelimit-reset": String(limit.reset),
    });
  }

  if (env.BUFFERED_TASKS_ROLE === "api") {
    await forwardToIngest(incoming);
  } else {
    await ingestBufferedItems(incoming);
  }
}

/** The item's raw packet; a 413 if it is over the item limit or was offloaded. */
export function itemPacket(
  payload: unknown,
  payloadType: string | undefined,
  where: string
): IOPacket {
  const packet = toRawPacket(payload, payloadType, where);
  const bytes = itemBytes(packet);
  if (packet.dataType === "application/store" || bytes > MAX_ITEM_BYTES) {
    throw new ServiceValidationError(
      `${where}buffered items are at most ${MAX_ITEM_BYTES / 1024}KB` +
        (packet.dataType === "application/store" ? "" : `, this one is ${bytes} bytes`) +
        `. Put large data in your own storage and buffer a reference to it.`,
      413
    );
  }
  return packet;
}

/** Stores already-validated items in the order given; resolves once all of them are written. */
export async function ingestBufferedItems(items: IncomingBufferItem[]): Promise<void> {
  await assertBufferStoreSupported();
  for (const envId of new Set(items.map((item) => item.envId))) {
    const over = heldTotals().over(envId);
    if (over) {
      bufferMetrics.itemsRefused.add(items.filter((item) => item.envId === envId).length, {
        reason: over.cap === "windows" ? "held_windows" : "held_items",
      });
      const what = over.cap === "windows" ? "open windows" : "items";
      // No page names the environment behind a held cap alert, so the log does.
      logRepeated(
        "warn",
        "Buffer held cap refused items",
        { envId, cap: over.cap, limit: over.limit },
        `held-cap:${envId}`
      );
      throw new BufferRateLimitError(
        {
          "x-ratelimit-limit": String(over.limit),
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Date.now() + HELD_CAP_RETRY_MS),
        },
        `This environment has ${over.limit.toLocaleString("en-US")} buffered ${what} waiting to ` +
          `run, the most it can hold. New items are refused until some of those windows have ` +
          `run; retry shortly.`
      );
    }
  }

  // Appended synchronously, so a request's items keep their order in the WAL.
  const ingest = getBufferIngest();
  const at = Date.now();
  await Promise.all(
    items.map((item) =>
      ingest.append({ ...item, at }).then(() => {
        // Counted per item: a request that fails part way still stored the rest.
        heldTotals().accepted(item.envId);
        bufferMetrics.itemsAccepted.add(1);
      })
    )
  );
}

function idempotencyTtlMs(ttl: string | undefined): number {
  const parsed = ttl ? parseNaturalLanguageDurationInMs(ttl) : undefined;
  return Math.min(parsed && parsed > 0 ? parsed : IDEMPOTENCY_HORIZON_MS, IDEMPOTENCY_HORIZON_MS);
}

/**
 * An API server collects items from concurrent requests for this long and forwards them to ingest
 * as one request (ingest's cost is per request, not per item). 0, 2 and 5ms measured the same
 * latency within noise.
 */
const FORWARD_WINDOW_MS = 2;
/** Most items, and bytes, one forward to ingest carries (a single larger request goes alone). */
const MAX_FORWARD_ITEMS = MAX_BUFFERED_BATCH_ITEMS;
const MAX_FORWARD_BYTES = 4 * 1024 * 1024;

/** What an API server sends ingest: the items of up to this many requests, one result each. */
export const IngestForwardBody = z.object({
  requests: z
    .array(z.object({ items: z.array(IncomingBufferItem).min(1).max(MAX_BUFFERED_BATCH_ITEMS) }))
    .min(1)
    .max(MAX_FORWARD_ITEMS),
});

const ingestForwarder = singleton(
  "bufferIngestForwarder",
  () =>
    new IngestForwarder<IncomingBufferItem>({
      windowMs: FORWARD_WINDOW_MS,
      maxItems: MAX_FORWARD_ITEMS,
      maxBytes: MAX_FORWARD_BYTES,
      send: sendToIngest,
      toError: forwardError,
    })
);

function forwardToIngest(items: IncomingBufferItem[]): Promise<void> {
  if (!env.BUFFERED_TASKS_INGEST_ORIGIN || !env.BUFFERED_TASKS_INGEST_SECRET) {
    throw new Error(
      "BUFFERED_TASKS_ROLE=api needs BUFFERED_TASKS_INGEST_ORIGIN and BUFFERED_TASKS_INGEST_SECRET"
    );
  }
  return ingestForwarder.forward(items);
}

/**
 * A forward with no full answer by then fails with a 503 for its callers to retry. Longer than the
 * 6s ingest takes at most to store or refuse an item, so ingest normally answers first.
 */
const FORWARD_TIMEOUT_MS = 10_000;

async function sendToIngest(
  requests: { items: IncomingBufferItem[] }[]
): Promise<IngestForwardResult[]> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${env.BUFFERED_TASKS_INGEST_ORIGIN}/internal/buffer/items`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [BUFFER_INGEST_SECRET_HEADER]: env.BUFFERED_TASKS_INGEST_SECRET!,
      },
      body: JSON.stringify({ requests }),
      // Never resend the secret to wherever a redirect points.
      redirect: "error",
      // Covers the body too.
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    logger.error("Buffer ingest service unreachable", { error });
    throw bufferUnavailableError();
  }

  if (!response.ok) {
    const error = (safeJson(text) as { error?: string } | undefined)?.error;
    throw forwardError({ status: response.status, error, headers: rateLimitHeaders(response) });
  }

  const body = safeJson(text) as { results?: IngestForwardResult[] } | undefined;
  if (body?.results?.length !== requests.length) {
    logger.error("Buffer ingest service answered with the wrong number of results");
    throw bufferUnavailableError();
  }
  return body.results;
}

function rateLimitHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

/**
 * The error a buffer request fails with for ingest's answer to it. Only a rate limit and an
 * unsupported store are the caller's to see; anything else (a wrong secret or role, a body one
 * version can't read during a deploy) is this server's problem, so the caller gets a 503 to retry.
 */
function forwardError({ status, error, headers }: IngestForwardResult): Error {
  if (status === 429) return new BufferRateLimitError(headers ?? {}, error);
  logger.error("Buffer ingest service refused a request", { status, error });
  if (status === 501) {
    return new BufferResponseError(error ?? "Not supported", 501, { "x-should-retry": "false" });
  }
  return bufferUnavailableError();
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toRawPacket(payload: unknown, payloadType = "application/json", where = ""): IOPacket {
  return payloadType === "application/json"
    ? {
        data: stringifyPayload(payload, `${where}Payload is too deeply nested to serialize`),
        dataType: payloadType,
      }
    : typeof payload === "string"
      ? { data: payload, dataType: payloadType }
      : { dataType: payloadType };
}
