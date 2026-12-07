import { Prisma } from "@trigger.dev/database";
import type { ActiveRunStoreContext } from "./context.js";

/**
 * A run this store does not hold. A P2025 of the control-plane Prisma class, with the message,
 * code and version of today's not-found error and Prisma's own `name`, so a caller that does not
 * look for this class sees what it sees today.
 */
export class ActiveRunNotHeldError extends Prisma.PrismaClientKnownRequestError {
  /** The run ids not held, distinct, in the order the caller named them. */
  readonly runIds: string[];
  readonly operation: string;
  /** The side the read went to. */
  readonly readFrom: "primary" | "replica";
  /** For a read of several runs: what the call would have returned for the runs it holds. */
  readonly heldResult?: unknown;

  constructor(args: {
    runIds: string[];
    operation: string;
    readFrom: "primary" | "replica";
    heldResult?: unknown;
  }) {
    super("No TaskRun found", { code: "P2025", clientVersion: Prisma.prismaVersion.client });
    this.runIds = args.runIds;
    this.operation = args.operation;
    this.readFrom = args.readFrom;
    this.heldResult = args.heldResult;
  }
}

/**
 * The answer of an operation for the runs it does not hold, chosen here and nowhere else.
 *
 * The rule every operation of this store follows: "not held" means the run's record key is absent.
 * The operation's own read or script decides it, never an earlier probe; a script answers it as a
 * reply value, and the operation then calls this. A held run whose filter or condition fails gets
 * the counterpart's answer, never this error. The snapshot block answers a run whose state is gone
 * as today's expired MemoryDB-only state instead.
 *
 * With no run ids, `answer`. When the counterpart throws for a missing run (`throwsWhenMissing`),
 * ActiveRunNotHeldError under both forms. Otherwise `answer` (today's value for a missing run)
 * under `"notFound"`, and ActiveRunNotHeldError under `"error"`, carrying `heldResult` for a read
 * of several runs.
 */
export function answerNotHeld<T>(
  context: Pick<ActiveRunStoreContext, "notHeldAnswer">,
  args: {
    runIds: string[];
    operation: string;
    readFrom: "primary" | "replica";
    answer: T;
    throwsWhenMissing?: boolean;
    heldResult?: unknown;
  }
): T {
  if (args.runIds.length === 0) return args.answer;
  if (!args.throwsWhenMissing && context.notHeldAnswer === "notFound") return args.answer;
  throw new ActiveRunNotHeldError({
    runIds: args.runIds,
    operation: args.operation,
    readFrom: args.readFrom,
    heldResult: args.heldResult,
  });
}
