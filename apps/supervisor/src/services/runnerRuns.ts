import { SimpleStructuredLogger } from "@trigger.dev/core/v3/utils/structuredLogger";
import type { Redis } from "ioredis";
import { attemptOfRunnerId } from "../util.js";

/**
 * The run a runner is executing, for a runner whose id does not name it: a warm-started runner, or
 * a restored one, whose id carries a checkpoint instead of an attempt. Its environment is the one
 * it was created for.
 */
export type RunnerRun = {
  runFriendlyId: string;
  attemptNumber: number;
};

const KEY_PREFIX = "runner-run:";
// A backstop for keys whose Runner delete was missed. A kill after this falls back to the stall path.
const TTL_SECONDS = 24 * 60 * 60;
export const RUNNER_RUNS_REDIS_COMMAND_TIMEOUT_MS = 1_000;

/**
 * Which run each runner is executing, so a kill the runtime reports for the runner fails that run.
 * Every call is best effort: a missing entry leaves the run to the stall path, as before. Write
 * failures are not logged one by one, since the client's error event already reports an outage.
 */
export class RunnerRuns {
  private readonly logger = new SimpleStructuredLogger("runner-runs");

  constructor(private readonly redis: Redis) {}

  /** Skips a cold start's runner, whose id already names its run and attempt. */
  record(runnerId: string | undefined, run: RunnerRun) {
    if (!runnerId || attemptOfRunnerId(runnerId, run.runFriendlyId) === run.attemptNumber) {
      return;
    }
    this.redis.set(KEY_PREFIX + runnerId, JSON.stringify(run), "EX", TTL_SECONDS).catch(() => {});
  }

  async get(runnerId: string): Promise<RunnerRun | undefined> {
    try {
      const value = await this.redis.get(KEY_PREFIX + runnerId);
      return value ? (JSON.parse(value) as RunnerRun) : undefined;
    } catch (error) {
      this.logger.warn("Failed to read runner run", { runnerId, error });
      return undefined;
    }
  }

  forget(runnerId: string) {
    this.redis.del(KEY_PREFIX + runnerId).catch(() => {});
  }
}
