import { getMeter } from "@internal/tracing";
import { logger } from "~/services/logger.server";
import {
  UNSTORABLE_TEXT_MESSAGE,
  hasUnstorableText,
  isDecimalTagError,
  isJsonTooDeeplyNestedError,
  isUnstorableTextError,
} from "~/utils/prismaErrors";
import { singleton } from "~/utils/singleton";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { ServiceValidationError } from "~/v3/services/common.server";

/**
 * The deepest trigger `context` the database saves, counted as `isNestedDeeperThan` counts.
 * Measured at every place a context is written (trigger, buffered trigger, v1 and v2 batch items):
 * 123 levels save and 124 are refused at all of them.
 */
export const TRIGGER_CONTEXT_MAX_DEPTH = 123;

/**
 * True when the database client writes `value` more than `limit` levels deep, each array or object
 * being one level. Follows the client's Json serializer:
 * - an own "__proto__" key is dropped, so it adds no depth;
 * - an object with a truthy "$type" is wrapped in one more object, and written as is.
 * In a subtree written as is, every own key counts and no key has a special meaning.
 * With `asParsed`, the whole value counts that way, as JSON.parse nested it. The serializer recurses
 * that deep before it drops anything, so that is the depth that can overflow its stack.
 * Stops at limit + 1.
 */
export function isNestedDeeperThan(
  value: unknown,
  limit: number,
  options?: { asParsed?: boolean }
): boolean {
  // A negative depth marks a node in a subtree the client writes as is. A third stack for that
  // flag made the walk up to 40% slower on a body of many small objects.
  const rootDepth = options?.asParsed ? -1 : 1;
  if (typeof value !== "object" || value === null) return false;
  if (limit < 1) return true;
  const nodes: object[] = [value];
  const depths: number[] = [rootDepth];
  // Returns true when a child of `node` is an array or object that would sit past the limit.
  const visit = (child: unknown, depth: number, childDepth: number) => {
    if (typeof child !== "object" || child === null) return false;
    if (depth === limit) return true;
    nodes.push(child);
    depths.push(childDepth);
    return false;
  };
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    let depth = depths.pop()!;
    let inAsIs = depth < 0;
    if (inAsIs) {
      depth = -depth;
    } else if (!Array.isArray(node) && (node as Record<string, unknown>).$type) {
      if (depth === limit) return true;
      depth++;
      inAsIs = true;
    }
    const childDepth = inAsIs ? -(depth + 1) : depth + 1;
    // Indexed and for...in loops: on a 3 MB body, for...of costs up to 20x as much on an array and
    // Object.values about twice as much on a wide object.
    if (Array.isArray(node)) {
      // eslint-disable-next-line prefer-for-of
      for (let i = 0; i < node.length; i++) if (visit(node[i], depth, childDepth)) return true;
    } else {
      for (const key in node) {
        if (key === "__proto__" && !inAsIs) continue;
        if (visit((node as Record<string, unknown>)[key], depth, childDepth)) return true;
      }
    }
  }
  return false;
}

// The serializer overflows only at thousands of levels, so a shallower context isn't the cause.
const STACK_OVERFLOW_MIN_DEPTH = 1_000;

/**
 * The 400 to answer when creating a run failed because of the caller's `context`, or undefined
 * when the context isn't the cause. Runs only after the create failed, so it never changes the
 * outcome of a trigger that saves.
 */
export function contextCreateError(error: unknown, context: unknown) {
  if (context === undefined) return;
  if (
    isJsonTooDeeplyNestedError(error) &&
    (isNestedDeeperThan(context, TRIGGER_CONTEXT_MAX_DEPTH) ||
      // The serializer also overflows on a deep subtree that it drops after serializing it.
      (error instanceof RangeError &&
        isNestedDeeperThan(context, STACK_OVERFLOW_MIN_DEPTH, { asParsed: true })))
  ) {
    return new ServiceValidationError("Context is too deeply nested", 400);
  }
  if (isDecimalTagError(error, context)) {
    return new ServiceValidationError("Context is not valid JSON for storage", 400);
  }
}

/**
 * The 400 to answer when creating a run failed on text the caller sent that can't be stored (a NUL
 * character or a lone surrogate, in `context`, tags or the concurrency key), or undefined for any
 * other error. Runs only after the create failed.
 */
export function unstorableTextCreateError(error: unknown, context: unknown) {
  if (!isUnstorableTextError(error)) return;
  return new ServiceValidationError(
    hasUnstorableText(context) ? "Context is not valid JSON for storage" : UNSTORABLE_TEXT_MESSAGE,
    400
  );
}

// The global flag, read from the in-memory flag snapshot, so no query per request. A stored value
// that isn't a valid mode is dropped when the snapshot loads, so it reads as "log".
function depthCheckMode() {
  return globalFlagsRegistry.current()?.[FEATURE_FLAG.triggerContextDepthCheck] ?? "log";
}

// Created on first use: a counter made before the global meter provider registers stays a no-op.
const overLimitCounter = () =>
  singleton("triggerContextDepthOverLimitCounter", () =>
    getMeter("trigger").createCounter("trigger.context_depth.over_limit", {
      description: "Trigger requests with a context nested deeper than the database accepts",
    })
  );

type CheckSource = {
  source: "trigger" | "batch";
  environmentId: string;
  organizationId: string;
  taskId?: string;
};

function overLimit(
  mode: "log" | "enforce",
  where: CheckSource & { itemIndex?: number },
  message: string
) {
  overLimitCounter().add(1, { mode, source: where.source });
  // Never log the context itself: it is caller data.
  logger.warn("Trigger context is nested deeper than the database accepts", {
    ...where,
    mode,
    limit: TRIGGER_CONTEXT_MAX_DEPTH,
  });
  if (mode === "enforce") {
    throw new ServiceValidationError(message, 400);
  }
}

/**
 * Check a trigger's `context` before anything is created. Only raw API callers send one (the SDK
 * doesn't), so a request without it costs nothing.
 */
export function checkTriggerContextDepth(context: unknown, where: Omit<CheckSource, "source">) {
  if (context === undefined) return;
  const mode = depthCheckMode();
  if (mode === "off") return;
  if (isNestedDeeperThan(context, TRIGGER_CONTEXT_MAX_DEPTH)) {
    overLimit(mode, { ...where, source: "trigger" }, "Context is too deeply nested");
  }
}

/**
 * Check every batch item's `context` before the batch is created. Reports the first item over.
 * Items with an idempotency key or a debounce are skipped: they can resolve to an existing run,
 * which succeeds today, so they keep the per-item database check.
 */
export function checkBatchContextDepth(
  items: ReadonlyArray<{
    context?: unknown;
    options?: { idempotencyKey?: unknown; debounce?: unknown };
  }>,
  where: Omit<CheckSource, "source" | "taskId">
) {
  const mode = depthCheckMode();
  if (mode === "off") return;
  const itemIndex = items.findIndex(
    (item) =>
      item.context !== undefined &&
      !item.options?.idempotencyKey &&
      !item.options?.debounce &&
      isNestedDeeperThan(item.context, TRIGGER_CONTEXT_MAX_DEPTH)
  );
  if (itemIndex !== -1) {
    overLimit(
      mode,
      { ...where, source: "batch", itemIndex },
      `Item ${itemIndex}: context is too deeply nested`
    );
  }
}
