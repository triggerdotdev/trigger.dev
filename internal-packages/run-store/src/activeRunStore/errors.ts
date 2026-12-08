import type { RunStoreOperations } from "./context.js";

/** An operation the active run store does not serve. Typed, so a caller can tell a refusal from a failure. */
export class ActiveRunStoreUnsupportedError extends Error {
  readonly operation: string;
  readonly detail?: string;
  constructor(operation: string, detail?: string) {
    super(`The active run store does not support ${operation}${detail ? ` (${detail})` : ""}`);
    this.name = "ActiveRunStoreUnsupportedError";
    this.operation = operation;
    this.detail = detail;
  }
}

/** A value the run-ops column cannot hold, refused before anything is encoded. */
export class ActiveRunRecordValueError extends Error {
  readonly column: string;
  constructor(column: string, reason: string) {
    super(`The active run record cannot hold this value in ${column}: ${reason}`);
    this.name = "ActiveRunRecordValueError";
    this.column = column;
  }
}

// The interface's synchronous operations: a refusal throws instead of rejecting.
const SYNCHRONOUS_OPERATIONS: ReadonlySet<string> = new Set([
  "getWaitpointKeyScope",
  "getWaitpointKeyScopes",
]);

/**
 * Operations this store does not serve yet. Each one rejects with ActiveRunStoreUnsupportedError
 * naming it and carrying `detail` (a synchronous operation throws it), sends no command and reads
 * none of its arguments.
 */
export function refuseOperations<K extends keyof RunStoreOperations>(
  names: readonly K[],
  detail?: string
): Pick<RunStoreOperations, K> {
  const operations: Record<string, () => unknown> = {};
  for (const name of names) {
    operations[name] = SYNCHRONOUS_OPERATIONS.has(name)
      ? () => {
          throw new ActiveRunStoreUnsupportedError(name, detail);
        }
      : () => Promise.reject(new ActiveRunStoreUnsupportedError(name, detail));
  }
  return operations as unknown as Pick<RunStoreOperations, K>;
}
