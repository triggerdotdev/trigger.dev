import {
  getSchemaParseFn,
  resourceCatalog,
  type BufferTaskOptions,
  type BufferWindowOptions,
  type inferSchemaIn,
  type InitOutput,
  type TaskSchema,
  type TaskWithSchemaOptions,
  type TriggerApiRequestOptions,
} from "@trigger.dev/core/v3";
import { parseNaturalLanguageDurationInMs } from "@trigger.dev/core/v3/isomorphic";
import { bufferItems_internal, createSchemaTask, type BufferTriggerOptions } from "./shared.js";

export type { BufferTaskOptions, BufferTriggerOptions, BufferWindowOptions };

/**
 * A buffered task: each trigger adds one item to the open window and resolves once the item is
 * stored. The window runs once with every item. Waiting on a single item is not supported;
 * `tasks.trigger` on a buffered task skips the buffer and runs a window of one item at once.
 */
export type BufferedTask<
  TIdentifier extends string,
  TSchema extends TaskSchema,
  TOutput = unknown,
> = {
  id: TIdentifier;
  /** Type only: what `run` returns, the output of direct triggers by id. */
  readonly __output?: TOutput;
  description?: string;
  schema?: TSchema;
  trigger: (
    payload: inferSchemaIn<TSchema>,
    options?: BufferTriggerOptions,
    requestOptions?: TriggerApiRequestOptions
  ) => Promise<void>;
  batchTrigger: (
    items: Array<{ payload: inferSchemaIn<TSchema>; options?: BufferTriggerOptions }>,
    requestOptions?: TriggerApiRequestOptions
  ) => Promise<void>;
};

const MAX_ITEMS_LIMIT = 1000;
const MIN_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15 * 60 * 1_000;

function validateWindow(id: string, options: BufferWindowOptions) {
  if (
    !Number.isInteger(options.maxItems) ||
    options.maxItems < 1 ||
    options.maxItems > MAX_ITEMS_LIMIT
  ) {
    throw new Error(
      `buffer.task "${id}": maxItems must be a whole number from 1 to ${MAX_ITEMS_LIMIT}, got ${options.maxItems}.`
    );
  }

  const maxDelayMs = parseNaturalLanguageDurationInMs(options.maxDelay);

  if (maxDelayMs === undefined || maxDelayMs < MIN_DELAY_MS || maxDelayMs > MAX_DELAY_MS) {
    throw new Error(
      `buffer.task "${id}": maxDelay must be a duration from 1s to 15m such as "5s" or "2m", got "${options.maxDelay}".`
    );
  }
}

/**
 * Creates a buffered task. Each trigger adds one item (validated with `schema`) to the open
 * window, and the window runs once with all of its items when it reaches `buffer.maxItems` or
 * `buffer.maxDelay` after its first item, whichever comes first.
 *
 * @example
 * ```ts
 * export const embedItems = buffer.task({
 *   id: "embed-items",
 *   schema: z.object({ id: z.string(), text: z.string() }),
 *   buffer: { maxItems: 100, maxDelay: "5s" },
 *   run: async (items) => {
 *     // items: { id: string; text: string }[]
 *   },
 * });
 *
 * await embedItems.trigger({ id: "doc_1", text: "..." });
 * ```
 */
function createBufferTask<
  TIdentifier extends string,
  TSchema extends TaskSchema,
  TOutput = unknown,
  TInitOutput extends InitOutput = any,
>(
  params: BufferTaskOptions<TIdentifier, TSchema, TOutput, TInitOutput>
): BufferedTask<TIdentifier, TSchema, TOutput> {
  validateWindow(params.id, params.buffer);

  if ((params as { ttl?: unknown }).ttl !== undefined) {
    throw new Error(
      `buffer.task "${params.id}": ttl is not supported. Accepted items always run, however long the backlog.`
    );
  }

  const { buffer: window, ...taskParams } = params;

  // The schema describes one item, so triggers are typed and validated per item. The executor
  // parses each item of the window with the same schema and passes `run` the array.
  const task = createSchemaTask(
    taskParams as unknown as TaskWithSchemaOptions<TIdentifier, TSchema, TOutput, TInitOutput>
  );

  resourceCatalog.updateTaskMetadata(task.id, {
    triggerSource: "buffer",
    buffer: { maxItems: window.maxItems, maxDelay: window.maxDelay },
  });

  const parsePayload = params.schema ? getSchemaParseFn(params.schema) : undefined;

  const trigger: BufferedTask<TIdentifier, TSchema, TOutput>["trigger"] = (
    payload,
    options,
    requestOptions
  ) =>
    bufferItems_internal(
      task.id,
      [{ payload, options }],
      parsePayload,
      "trigger()",
      requestOptions
    );

  return {
    id: task.id,
    description: task.description,
    schema: task.schema,
    trigger,
    batchTrigger: (items, requestOptions) =>
      bufferItems_internal(task.id, items, parsePayload, "batchTrigger()", requestOptions),
  };
}

/** The item type of a buffered task, for triggering it by id. */
export type BufferedTaskItem<TTask> =
  TTask extends BufferedTask<string, infer TSchema> ? inferSchemaIn<TSchema> : never;

/**
 * Adds one item to a buffered task by id, for code that doesn't import the task. The item is
 * validated against the task's schema in the worker.
 *
 * @example
 * ```ts
 * import type { embedItems } from "~/trigger/embed";
 * await buffer.trigger<typeof embedItems>("embed-items", { id: "doc_1", text: "..." });
 * ```
 */
function triggerById<TTask extends BufferedTask<string, any>>(
  id: TTask["id"],
  payload: BufferedTaskItem<TTask>,
  options?: BufferTriggerOptions,
  requestOptions?: TriggerApiRequestOptions
): Promise<void> {
  return bufferItems_internal(id, [{ payload, options }], undefined, "trigger()", requestOptions);
}

/** Adds many items to a buffered task by id in one call, split into requests by count and size. */
function batchTriggerById<TTask extends BufferedTask<string, any>>(
  id: TTask["id"],
  items: Array<{ payload: BufferedTaskItem<TTask>; options?: BufferTriggerOptions }>,
  requestOptions?: TriggerApiRequestOptions
): Promise<void> {
  return bufferItems_internal(id, items, undefined, "batchTrigger()", requestOptions);
}

export const buffer = {
  task: createBufferTask,
  trigger: triggerById,
  batchTrigger: batchTriggerById,
};
