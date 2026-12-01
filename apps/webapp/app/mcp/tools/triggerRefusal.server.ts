import { EngineServiceValidationError } from "@internal/run-engine";
import { OutOfEntitlementError } from "~/v3/outOfEntitlementError.server";
import { QueueSizeLimitExceededError, ServiceValidationError } from "~/v3/services/common.server";
import type { McpToolResult } from "../gate/withMcpToolAuth.server";
import { fence, plainError } from "./format/toolErrors";

const isRetryLater = (status: number | undefined) =>
  status !== undefined && (status >= 500 || status === 429);

type Refusal = {
  tool: string;
  /** What was being done, as in "The trigger was refused". */
  what: string;
  /** What is true when the refusal is certain, as in "Nothing was triggered." */
  nothing: string;
  /** What is true even when the cause is transient, as in "This call did not trigger a run." */
  didNot: string;
  idempotencyKeyGiven?: boolean;
};

const IDEMPOTENCY_HINT =
  "A run with this idempotency key may already exist; while the key is still active, calling this tool again with the same idempotency key returns that run rather than creating another.";

/** Answers a refused write with the next step that is true for its cause, or undefined for other errors. */
export function serviceRefusal(error: unknown, refusal: Refusal): McpToolResult | undefined {
  const { tool, what, nothing, didNot, idempotencyKeyGiven } = refusal;
  if (error instanceof OutOfEntitlementError) {
    return plainError(
      `This organization cannot trigger runs right now because of its plan or billing state. ${nothing} Resolve it in the dashboard, then try again.`
    );
  }
  if (error instanceof QueueSizeLimitExceededError) {
    return plainError(
      `The queue of this environment is full: ${fence(error.message, "trigger-error", 500)}. ${nothing} Call ${tool} again once queued runs have drained.`
    );
  }
  if (error instanceof ServiceValidationError || error instanceof EngineServiceValidationError) {
    const reason = fence(error.message, "trigger-error", 500);
    return plainError(
      isRetryLater(error.status)
        ? `${what} could not be completed right now: ${reason}. ${didNot}${idempotencyKeyGiven ? ` ${IDEMPOTENCY_HINT}` : ""} Call ${tool} again later.`
        : `${what} was refused: ${reason}. ${nothing} If this names an argument, correct it and call ${tool} again.`
    );
  }
  return undefined;
}

export const triggerRefusal = (error: unknown, tool: string, idempotencyKeyGiven = false) =>
  serviceRefusal(error, {
    tool,
    what: "The trigger",
    nothing: "Nothing was triggered.",
    didNot: "This call did not trigger a run.",
    idempotencyKeyGiven,
  });
