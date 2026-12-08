import type { RedisClient } from "@internal/redis";
import type { Logger } from "@trigger.dev/core/logger";
import { isTransientRedisClientError } from "../redisSnapshotStore.js";
import {
  SnapshotReadUnavailableError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";
import { ActiveRunStoreUnavailableError, ActiveRunWriteCheckRefusedError } from "./errors.js";

/** Read retry backoff, as the snapshot store's. The total stays shorter than one command timeout. */
const READ_RETRY_DELAYS_MS = [50, 150] as const;

type CommandSender = (...args: Array<string | number>) => Promise<unknown>;

/**
 * Waits until the connection a command of this kind is sent on can take it; rejects when it cannot.
 * `"write"` and `"read"` are sent on the primary client, `"replicaRead"` on the replica client.
 */
export type ActiveRunBeforeCommand = (kind: "write" | "read" | "replicaRead") => Promise<void>;

/** The store's metrics. Every label is a fixed value, never an id. */
export type ActiveRunStoreMetrics = {
  recordWriteRefused(refusal: "deadline" | "unavailable" | "misconfigured"): void;
};

/**
 * The error for a write whose readiness hook rejected, so nothing was sent: `"misconfigured"` when
 * the hook got an answer that refuses writes (an ActiveRunWriteCheckRefusedError, whose cause is
 * the refused check's error), `"unavailable"` for any other rejection (no answer).
 */
export function writeNotSentError(
  runId: string,
  reason: string,
  rejection: unknown
): ActiveRunStoreUnavailableError {
  if (rejection instanceof ActiveRunWriteCheckRefusedError) {
    return new ActiveRunStoreUnavailableError(runId, reason, {
      refusal: "misconfigured",
      cause: rejection.cause,
    });
  }
  return new ActiveRunStoreUnavailableError(runId, reason, {
    refusal: "unavailable",
    cause: rejection,
  });
}

/** Runs the active run store's scripts and turns every client error into a retryable error. */
export class ActiveRunScriptRunner {
  readonly #client: RedisClient;
  readonly #logger: Logger;
  readonly #defined = new Set<string>();
  readonly #beforeCommand: ActiveRunBeforeCommand | undefined;
  readonly #metrics: ActiveRunStoreMetrics | undefined;

  constructor(
    client: RedisClient,
    logger: Logger,
    beforeCommand?: ActiveRunBeforeCommand,
    metrics?: ActiveRunStoreMetrics
  ) {
    this.#client = client;
    this.#logger = logger;
    this.#beforeCommand = beforeCommand;
    this.#metrics = metrics;
  }

  /**
   * Registers a script with no fixed key count, so each call passes its own. Every command name of
   * this store starts with `activeRun`, so it cannot collide with the snapshot store's commands on
   * the same client. A name this runner has already defined returns at once and does not call
   * `defineCommand` again, so a module factory called once per transaction unit costs nothing.
   */
  define(name: string, lua: string): void {
    if (this.#defined.has(name)) return;
    this.#client.defineCommand(name, { lua });
    this.#defined.add(name);
  }

  /**
   * Runs the command once and never retries it: a timed-out write may have applied, and a script
   * stopped by an error keeps the commands it ran before the error. Every error from the call that
   * sends the command (a timeout, a closed connection, a cluster error, a server reply error) is
   * thrown as SnapshotWriteUnavailableError with phase "finalize", whose outcome is unknown. An
   * error raised before the command is sent (a command name never defined) is thrown as it is.
   *
   * A write that rejects with the retryable error may have applied, so a caller that retries must
   * tolerate a write that already applied, as callers of the snapshot store do. A script of this
   * store answers a refusal as a reply value, never as an error.
   *
   * With a `beforeCommand` hook, the write first awaits it; a rejection there sends nothing, is
   * counted, and is thrown as ActiveRunStoreUnavailableError (see `writeNotSentError`), a
   * SnapshotWriteUnavailableError with phase "transaction": the write certainly did not apply, so a
   * caller may redo it. `args` given as a function is called after the hook, just before the
   * command is sent, so a value it computes (a deadline) does not count the hook's wait.
   */
  async write(
    runId: string,
    name: string,
    keys: string[],
    args: string[] | (() => string[])
  ): Promise<unknown> {
    if (this.#beforeCommand) {
      try {
        await this.#beforeCommand("write");
      } catch (rejection) {
        const error = writeNotSentError(runId, `${name} not sent`, rejection);
        this.#metrics?.recordWriteRefused(error.refusal);
        throw error;
      }
    }
    const commands = this.#client as unknown as Record<string, CommandSender>;
    // A name never defined throws the client's TypeError here, before anything is sent.
    const reply = commands[name](
      keys.length,
      ...keys,
      ...(typeof args === "function" ? args() : args)
    );
    try {
      return await reply;
    } catch (cause) {
      throw new SnapshotWriteUnavailableError(runId, `${name} failed`, {
        cause,
        phase: "finalize",
      });
    }
  }

  /**
   * Retries a read on a transient client error, then throws whatever is left as the snapshot
   * store's retryable read error. With a `beforeCommand` hook, it is awaited once before the first
   * attempt, for the client the read is sent on (`from`, the primary when absent); a rejection there
   * sends nothing, is not retried, and is thrown as that read error.
   */
  async read<T>(
    runId: string,
    operation: string,
    read: () => Promise<T>,
    from: RedisClient = this.#client
  ): Promise<T> {
    if (this.#beforeCommand) {
      try {
        await this.#beforeCommand(from === this.#client ? "read" : "replicaRead");
      } catch (cause) {
        throw new SnapshotReadUnavailableError(runId, `${operation} failed`, { cause });
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        const delayMs = READ_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !isTransientRedisClientError(error)) {
          throw new SnapshotReadUnavailableError(runId, `${operation} failed`, { cause: error });
        }
        this.#logger.debug("ActiveRunScriptRunner retrying read after a transient client error", {
          operation,
          attempt: attempt + 1,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
}
