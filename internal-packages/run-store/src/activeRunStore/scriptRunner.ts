import type { RedisClient } from "@internal/redis";
import type { Logger } from "@trigger.dev/core/logger";
import { isTransientRedisClientError } from "../redisSnapshotStore.js";
import {
  SnapshotReadUnavailableError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";

/** Read retry backoff, as the snapshot store's. The total stays shorter than one command timeout. */
const READ_RETRY_DELAYS_MS = [50, 150] as const;

type CommandSender = (...args: Array<string | number>) => Promise<unknown>;

/** Runs the active run store's scripts and turns every client error into a retryable error. */
export class ActiveRunScriptRunner {
  readonly #client: RedisClient;
  readonly #logger: Logger;
  readonly #defined = new Set<string>();

  constructor(client: RedisClient, logger: Logger) {
    this.#client = client;
    this.#logger = logger;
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
   */
  async write(runId: string, name: string, keys: string[], args: string[]): Promise<unknown> {
    const commands = this.#client as unknown as Record<string, CommandSender>;
    // A name never defined throws the client's TypeError here, before anything is sent.
    const reply = commands[name](keys.length, ...keys, ...args);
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
   * store's retryable read error.
   */
  async read<T>(runId: string, operation: string, read: () => Promise<T>): Promise<T> {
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
